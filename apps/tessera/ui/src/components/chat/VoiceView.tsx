import { createEffect, createMemo, onMount, Show } from "solid-js";
import type { View } from "../../lib/voice/flow";
import { Icon } from "../icons";
import "../../styles/voice-view.css";

const labels = { approval: "Needs you in the chat", listening: "Listening", sending: "Hearing you", waiting: "Thinking", speaking: "Speaking", paused: "Paused", starting: "Starting", idle: "" };

export function VoiceView(props: {
  view: View; approval: boolean; fault: string; back(): void; mute(): void; interrupt(): void; stop(): void;
}) {
  const phase = createMemo(() => props.fault ? "error" : props.approval && props.view.phase !== "speaking" ? "approval" : props.view.phase);
  const label = createMemo(() => {
    const p = phase();
    return p === "error" ? "Voice ended" : p === "approval" ? "Approval needed" : props.view.note || (props.view.muted && p === "listening" ? "Microphone muted" : labels[p]);
  });
  const level = createMemo(() => phase() === "speaking" || (phase() === "listening" && props.view.mic) ? props.view.level : 0);
  const stepped = createMemo(() => Math.round(level() * 5) / 5);
  const live = createMemo(() => props.view.live);
  const heard = createMemo(() => props.view.heard);
  const caption = createMemo(() => props.view.caption);
  let back!: HTMLButtonElement;
  let words!: HTMLDivElement;
  let answer!: HTMLDivElement;
  let follow = true;
  createEffect(() => {
    if (!live()) follow = true;
    if (words && follow) words.scrollTop = words.scrollHeight;
  });
  createEffect(() => { if (caption() && answer) answer.scrollTop = 0; });
  onMount(() => back.focus({ preventScroll: true }));
  return <section class="voice-view" aria-label="Voice conversation" data-phase={phase()} data-mic={props.view.mic || undefined} data-muted={props.view.muted || undefined}>
    <header class="voice-view-head">
      <button ref={back} type="button" class="btn btn-ghost" onClick={props.back}><Icon name="arrowLeft" size={16} /> Back to chat</button>
    </header>
    <div class="voice-view-body">
      <div class="voice-view-stage" aria-hidden="true">
        <div class="voice-reed" style={{ "--voice-level": level(), "--voice-stepped": stepped() }}>
          <b /><i /><i /><i /><b />
        </div>
      </div>
      <div class="voice-view-readout">
        <div class="voice-view-state" role="status">{label()}<Show when={props.view.mic && phase() !== "listening"}><span class="sr-only">. Microphone on.</span></Show></div>
        <Show when={props.fault || phase() === "approval"} fallback={
          <>
            <div ref={words} class="voice-view-words" classList={{ "voice-view-current": !!live() }} role="region" aria-label="Your words" tabIndex={live() || heard() ? 0 : undefined} onScroll={e => { const el = e.currentTarget; follow = el.scrollHeight - el.scrollTop - el.clientHeight <= 4; }}>
              <span class="voice-settled">{live()?.settled ?? heard()}</span><span class="voice-forming">{live()?.forming}</span>
            </div>
            <div ref={answer} class="voice-view-caption" role="region" aria-label="Answer being spoken" tabIndex={caption() ? 0 : undefined}>{caption()}</div>
          </>
        }>
          <p class="voice-view-message">{props.fault || "Go back to chat to review the request."}</p>
        </Show>
      </div>
    </div>
    <footer class="voice-view-controls">
      <button type="button" class="btn btn-ghost" disabled={(!props.view.mic && !props.view.muted) || !!props.view.reopening} onClick={props.mute}>
        <Icon name={props.view.muted ? "micOff" : "mic"} size={18} />{props.view.muted ? "Unmute" : "Mute"}
      </button>
      <button type="button" class="btn btn-ghost" disabled={phase() !== "speaking" && phase() !== "waiting" && phase() !== "paused"} onClick={props.interrupt}>
        <Icon name="stop" size={16} />Interrupt
      </button>
      <button type="button" class="btn btn-ghost voice-view-end" aria-label="End voice conversation" onClick={props.stop}>End</button>
    </footer>
  </section>;
}
