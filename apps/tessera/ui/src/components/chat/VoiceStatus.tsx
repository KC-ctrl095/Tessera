import { createEffect, createMemo, Show } from "solid-js";
import type { View } from "../../lib/voice/flow";

export function VoiceStatus(props: { view: View; stop(): void; interrupt(): void; resume?: () => void }) {
  const labels = { approval: "Needs you in the chat", listening: "Listening", sending: "Hearing you", waiting: "Thinking", speaking: "Speaking", paused: "Paused", starting: "Starting", idle: "" };
  const phase = () => props.view.phase;
  const label = () => props.view.note || (props.view.muted && phase() === "listening" ? "Microphone muted" : labels[phase()]);
  const live = createMemo(() => props.view.live);
  let words: HTMLDivElement | undefined;
  let follow = true;
  createEffect(() => {
    if (!live()) follow = true;
    if (words && follow) words.scrollTop = words.scrollHeight;
  });
  return <div class="voice-status" data-phase={phase()} data-mic={props.view.mic || undefined}>
    <div class="voice-status-row">
      <span class="voice-mark" aria-hidden="true" style={{ "--voice-level": props.view.level }}><i /><i /><i /></span>
      <span class="voice-label" role="status" title={label()}>{label()}<Show when={props.view.mic && phase() !== "listening"}><span class="sr-only">. Microphone on.</span></Show></span>
      <Show when={props.resume}>
        <button type="button" class="btn btn-sm btn-ghost voice-resume" onClick={props.resume}>Voice view</button>
      </Show>
      <Show when={props.view.conversation && (phase() === "speaking" || phase() === "waiting" || phase() === "paused")}>
        <button type="button" class="btn btn-sm btn-ghost" onClick={props.interrupt}>Interrupt</button>
      </Show>
      <button type="button" class="btn btn-sm btn-ghost" aria-label={phase() === "idle" ? "Dismiss voice status" : props.view.conversation ? "End voice conversation" : "Cancel dictation"} onClick={props.stop}>{phase() === "idle" ? "Dismiss" : props.view.conversation ? "End" : "Cancel"}</button>
    </div>
    <Show when={props.view.useDevice || props.view.retry}>
      <div class="voice-status-row">
        <Show when={props.view.retry}>{retry => <button type="button" class="btn btn-sm btn-ghost" onClick={() => void retry()()}>Retry recording</button>}</Show>
        <Show when={props.view.useDevice}>{use => <button type="button" class="btn btn-sm btn-ghost" onClick={() => void use()()}>Use device</button>}</Show>
      </div>
    </Show>
    <Show when={props.view.conversation}>
      <div class="voice-words" ref={words} role="region" aria-label="Your words" tabIndex={live() ? 0 : undefined} onScroll={e => { const el = e.currentTarget; follow = el.scrollHeight - el.scrollTop - el.clientHeight <= 4; }}>
        <span class="voice-settled">{live()?.settled}</span><span class="voice-forming">{live()?.forming}</span>
      </div>
    </Show>
  </div>;
}
