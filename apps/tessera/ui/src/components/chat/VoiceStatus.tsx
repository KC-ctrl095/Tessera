import { Show } from "solid-js";
import { Icon } from "../icons";
import type { View } from "../../lib/voice/flow";

export function VoiceStatus(props: { view: View; stop(): void; interrupt(): void }) {
  const labels = { listening: "Listening", sending: "Hearing your words", waiting: "Thinking", speaking: "Speaking", starting: "Starting", idle: "" };
  const phase = () => props.view.phase;
  return <div class="voice-status" data-phase={phase()}>
    <Show when={props.view.conversation} fallback={<span class="rec-dot" classList={{ quiet: phase() === "sending" }} aria-hidden="true" />}>
      <Icon name={phase() === "listening" ? "mic" : phase() === "speaking" ? "waveform" : "clock"} size={18} class="voice-mark" />
    </Show>
    <span class="voice-label" role="status" title={props.view.note || labels[phase()]}>{props.view.note || labels[phase()]}</span>
    <span class="voice-level" aria-hidden="true"><i style={{ transform: `scaleX(${Math.max(0.04, props.view.level)})` }} /></span>
    <Show when={props.view.conversation && (phase() === "speaking" || phase() === "waiting")}>
      <button type="button" class="btn btn-sm btn-ghost" onClick={props.interrupt}>Interrupt</button>
    </Show>
    <button type="button" class="btn btn-sm btn-ghost" aria-label={props.view.conversation ? "End voice conversation" : "Cancel dictation"} onClick={props.stop}>{props.view.conversation ? "End" : "Cancel"}</button>
  </div>;
}
