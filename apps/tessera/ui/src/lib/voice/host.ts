// Deferred orchestration, owned by ChatPane after the first voice tap.
// The owner is ChatPane, not Composer: sending the first message replaces the hero.
import { createComponent, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { render } from "solid-js/web";
import { abortSession } from "../actions";
import { sendMessage, startChat, type Message, type Talk } from "../send";
import { api, setState, state, voiceRouteTick, type SessionState } from "../store";
import { draftIdentity, flushDrafts, getDraft, paneReplacement, setDraft, signInGeneration, workspace } from "../workspace";
import { onDemand } from "../onDemand";
import { errorMessage, settingsTab, toastError } from "../ui";
import { connectionGeneration } from "../connectionGeneration";
import { backend } from "../backend";
import { voices } from "../transport";
import type { VoiceSend } from "../voice-host";
import type { Conversation } from "./conversation";
import type { View } from "./flow";
import { outputLost, ROUTE_GRACE_MS, ROUTE_SETTLE_MS } from "./route";
import { claimInert } from "../inert";
import { boardNote, boardOpen, conversation } from "../agentFrames";

import { VoiceStatus } from "../../components/chat/VoiceStatus";
import { VoiceView } from "../../components/chat/VoiceView";

// The compact voice is what everyone gets, until the full view is ready to take its place.
const fullVoiceView = false;

const voicePart = onDemand(() => import("./conversation"), "voice");
let activeStop: (() => void) | undefined;

export type VoiceEngineChoice = "openrouter" | "device" | "server";
/** An explicit user choice only. Never invoke this as a silent fallback. */
export async function enableVoice(engine: VoiceEngineChoice) {
  const generation = connectionGeneration();
  const config = await api.getVoice();
  if (!state.ready || generation !== connectionGeneration()) throw new Error("Voice choice ended when the server changed.");
  const saved = await api.saveVoice({ ...config, engine }, null);
  if (!state.ready || generation !== connectionGeneration()) throw new Error("Voice choice ended when the server changed.");
  setState("server", { voice_engine: saved.engine, voice_talk: saved.talk ? saved.talk === "offered" : undefined });
  return saved;
}

export function createVoiceHost(paneId: string, session: () => SessionState | undefined, end: () => void, visible: () => boolean) {
  const [view, setView] = createSignal<View>({ phase: "idle", conversation: false, level: 0, note: "" });
  const [controller, setController] = createSignal<Conversation>();
  const talking = createMemo(() => view().conversation && view().phase !== "idle");
  createEffect(() => { if (talking()) conversation(); });
  const on = createMemo(() => view().phase !== "idle");
  createEffect(() => { if (on()) { voices.add(view); onCleanup(() => voices.delete(view)); } });
  createEffect(() => { void controller()?.boardOpen(boardOpen()); });
  const [screen, setScreen] = createSignal(false);
  const [fault, setFault] = createSignal("");
  const [choice, setChoice] = createSignal<{ key: boolean; busy: boolean; error: string }>();
  let pendingChoice: { conversation: boolean; selection?: [number, number] } | undefined;
  let loading: Promise<Conversation> | undefined;
  let generation = 0, disposed = false;
  const target = () => {
    const pane = workspace.panes[paneId], chat = pane?.content;
    return { pane, revision: pane ? paneReplacement(pane) : 0, key: draftIdentity(paneId), id: chat?.type === "chat" ? chat.sessionId : undefined, connection: connectionGeneration() };
  };
  let pinned: ReturnType<typeof target> | undefined, ownChat: string | undefined;
  const matches = (next = target()) => {
    if (!pinned || pinned.pane !== next.pane || pinned.connection !== next.connection) return false;
    if (pinned.key === next.key && pinned.revision === next.revision) return true;
    if (pinned.id === null && ownChat && next.id === ownChat && next.revision === pinned.revision + 1) {
      pinned = next; ownChat = undefined;
      return true;
    }
    return false;
  };
  let interrupting: Promise<void> | undefined;
  let sendFromComposer: VoiceSend | undefined;
  const bindSend = (send: VoiceSend) => {
    sendFromComposer = send;
    return () => { if (sendFromComposer === send) sendFromComposer = undefined; };
  };
  let outputs: MediaDeviceInfo[] | undefined, startedAt = 0;
  let graceTimer: ReturnType<typeof setTimeout> | undefined, routeTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = (preserve = true) => {
    generation++; clearTimeout(graceTimer); clearTimeout(routeTimer); outputs = undefined;
    setScreen(false); setFault(""); controller()?.stop(preserve); pinned = undefined; ownChat = undefined; setChoice(undefined); pendingChoice = undefined; setView({ phase: "idle", conversation: false, level: 0, note: "" }); if (activeStop === stop) activeStop = undefined;
  };
  // The full view makes the chat inert, but is still inside the same visible tile.
  const available = () => visible() && !document.hidden;
  let routeTick = voiceRouteTick();
  createEffect(() => {
    const next = target(), nextTick = voiceRouteTick(), shown = available();
    const changed = nextTick !== routeTick;
    routeTick = nextTick;
    if (pinned && (!shown || !matches(next))) stop(false);
    if (!state.ready || (activeStop === stop && !pendingChoice && (changed || state.server?.voice_engine === "off"))) stop();
  });
  // start() is asynchronous. Re-enter update on readiness so an existing chat
  // subscribes to nested streaming fields, without re-running the off guard.
  const ready = createMemo(() => view().phase !== "starting");
  createEffect(() => { if (ready()) controller()?.update(session()); });
  const away = () => { if (document.hidden) stop(); };
  const back = () => { if (view().phase === "idle") stop(); else setScreen(false); };
  const key = (e: KeyboardEvent) => {
    if (!screen() && view().phase === "idle" && !choice() && !(view().note && e.key === "Escape")) return;
    if (e.key === "Escape" && (e.defaultPrevented || document.querySelector(".inline-full:focus-within, .pane.focused .inline-full"))) return;
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); if (screen()) back(); else stop(); }
    else if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !view().conversation) {
      e.preventDefault(); e.stopPropagation();
      if (view().phase === "listening") controller()?.finish(false);
      else stop();
    }
  };
  document.addEventListener("visibilitychange", away);
  document.addEventListener("keydown", key, true);
  // Voice ends only when a sound output went away after the first seconds
  // (see ./route). A microphone that disconnects ends its own recording.
  const routeChanged = () => {
    if (!pinned) return;
    const gen = generation;
    clearTimeout(routeTimer);
    routeTimer = setTimeout(async () => {
      if (gen !== generation || view().phase === "idle") return;
      const now = await navigator.mediaDevices?.enumerateDevices?.().then(all => all.filter(d => d.kind === "audiooutput"), () => undefined);
      if (!now || gen !== generation || view().phase === "idle") return;
      const lost = !!outputs && performance.now() - startedAt > ROUTE_GRACE_MS && outputLost(outputs, now);
      outputs = now;
      if (lost) { stop(); toastError(new Error("Your headphones or speaker changed. Tap voice to start again."), "Voice"); }
    }, ROUTE_SETTLE_MS);
  };
  const pageAway = () => stop();
  window.addEventListener("pagehide", pageAway);
  navigator.mediaDevices?.addEventListener?.("devicechange", routeChanged);
  const dropStatus = backend.onStatus(status => { if (status.state !== "connected" && activeStop === stop) stop(pinned?.key === draftIdentity(paneId)); });
  onCleanup(() => { dropStatus(); disposed = true; stop(false); document.removeEventListener("visibilitychange", away); document.removeEventListener("keydown", key, true); window.removeEventListener("pagehide", pageAway); navigator.mediaDevices?.removeEventListener?.("devicechange", routeChanged); });
  const start = async (conversation: boolean, selection?: [number, number], tappedAt = Date.now()) => {
    if (!available()) return;
    activeStop?.(); activeStop = stop; pinned = target();
    const gen = ++generation;
    // The first reading of the outputs, once the system has settled.
    startedAt = performance.now();
    graceTimer = setTimeout(routeChanged, ROUTE_GRACE_MS);
    const off = state.server?.voice_engine === "off" || (!state.server?.voice_engine && !state.server?.voice);
    // Talk only where a good voice can answer, else the same tap takes dictation. With voice
    // off the person is asked first, and the voice they choose decides.
    if (!off) conversation &&= state.server?.voice_talk !== false;
    setScreen(fullVoiceView && conversation);
    setView({ phase: "starting", conversation, level: 0, note: "Loading voice…" });
    try {
      if (off) {
        const config = await api.getVoice();
        if (disposed || gen !== generation || !available()) return;
        pendingChoice = { conversation, selection };
        setScreen(false);
        setView({ phase: "idle", conversation: false, level: 0, note: "" });
        setChoice({ key: !!config.openrouter_key, busy: false, error: "" });
        return;
      }
      setChoice(undefined); pendingChoice = undefined;
      const part = voicePart.get() ?? await (voicePart.error() ? voicePart.retry() : voicePart.load());
      if (disposed || gen !== generation || !available()) return;
      if (!part) { stop(); return; }
      loading ??= Promise.resolve(new part.Conversation({
        view: setView,
        inFront: () => available() && document.hasFocus() && !settingsTab() && workspace.focused() === paneId && state.ready && matches(),
        session: () => matches() ? session()?.info.id : undefined,
        online: () => state.ready,
        draft: (text) => { if (available() && pinned?.key === draftIdentity(paneId)) setDraft(paneId, text, pinned.key); },
        async send(text, conversation) {
          const sendingGeneration = generation, login = signInGeneration();
          const guard = () => {
            if (disposed || login !== signInGeneration() || sendingGeneration !== generation || !available() || !matches() || (conversation && (!state.ready || !!session()?.approvals.length))) throw new Error("Voice ended before this was sent");
          };
          // Dictated words are a message like a typed one: they wait for the network.
          const talk: Talk | undefined = conversation ? { guard, created: (id) => { if (available() && sendingGeneration === generation && matches()) ownChat = id; } } : undefined;
          await interrupting; interrupting = undefined;
          guard();
          // From here on the words are a message in the chat, whatever becomes of the talk.
          if (sendFromComposer) return sendFromComposer(text, conversation, talk);
          setDraft(paneId, "", pinned!.key);
          flushDrafts();
          const message: Message = { content: [{ type: "text", text }], files: [], delivery: "steer", voice: conversation || undefined, paneId };
          return pinned?.id ? sendMessage(pinned.id, message, talk) : startChat(paneId, message, talk);
        },
        // Talking over the spoken answer stops that turn, and only the turn: a whole-chat Stop
        // here ended helpers and background commands with every spoken message. Where the turn
        // cannot be stopped alone it goes on, and words said while the agent works quietly stop
        // nothing. Either way what was said is steered in and read at the agent's next step.
        interrupt: (talking) => {
          const id = available() && matches() && pinned?.id;
          if (!id || !talking) return;
          interrupting = state.server?.scoped_stop ? api.abort(id, "abort_turn").then(() => {}, () => {}) : abortSession(id);
        },
        error: (e) => { if (screen()) setFault(errorMessage(e)); else toastError(e, "Voice"); },
      }, fullVoiceView));
      const c = await loading;
      if (disposed || gen !== generation || !available()) return;
      setController(c);
      const draft = getDraft(paneId), [a, b] = selection ?? [draft.length, draft.length];
      await c.start(conversation, session(), conversation ? "" : draft.slice(0, a), conversation ? "" : draft.slice(b), tappedAt);
    } catch (e) { if (!disposed && gen === generation) { loading = undefined; stop(); toastError(e, "Voice"); } }
  };
  const choose = async (engine: VoiceEngineChoice) => {
    const offered = choice(), pending = pendingChoice, gen = generation;
    if (!offered || offered.busy || !pending) return;
    const tappedAt = Date.now();
    setChoice({ ...offered, busy: true, error: "" });
    try {
      await enableVoice(engine);
      if (!disposed && gen === generation) await start(pending.conversation, pending.selection, tappedAt);
    } catch (e) { if (!disposed && gen === generation) setChoice({ ...offered, busy: false, error: errorMessage(e) }); }
  };
  const canResume = createMemo(() => fullVoiceView && view().conversation && !screen());
  const resume = () => { if (canResume()) setScreen(true); };
  const interrupt = () => controller()?.interrupt();
  const status = () => createComponent(VoiceStatus, { get view() { const note = boardNote(); return note ? { ...view(), note, mic: false } : view(); }, get resume() { return canResume() ? resume : undefined; }, stop: end, interrupt });
  if (fullVoiceView) createEffect(() => {
    if (!screen()) return;
    const chat = document.querySelector<HTMLElement>(`.pane[data-pane-id="${CSS.escape(paneId)}"] > .chat`);
    if (!chat?.parentElement) { setScreen(false); return; }
    // Leave the chat mounted so its draft, follow position and approvals survive the visit.
    const slot = document.createElement("div");
    slot.className = "voice-view-slot";
    chat.after(slot);
    // Shared with a figure's full view over the same chat (lib/inert.ts): the last one out uncovers it.
    const uncover = claimInert([chat]);
    chat.dataset.voiceView = "true";
    const unmount = render(() => createComponent(VoiceView, {
      get view() { return view(); }, get fault() { return fault(); }, get approval() { return !!session()?.approvals.length; },
      back, mute: () => void controller()?.toggleMute(), interrupt, stop: end,
    }), slot);
    onCleanup(() => {
      unmount(); slot.remove();
      uncover();
      delete chat.dataset.voiceView;
      queueMicrotask(() => {
        if (document.hidden || document.activeElement !== document.body) return;
        chat.querySelector<HTMLButtonElement>(".voice-resume, .voice-call")?.focus({ preventScroll: true });
      });
    });
  });
  return { view, start, stop, status, bindSend, choice, choose,
    error: voicePart.error, finish: (send = false) => controller()?.finish(send) };
}
