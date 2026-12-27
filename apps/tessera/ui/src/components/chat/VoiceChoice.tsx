import { Show } from "solid-js";
import type { createVoiceHost } from "../../lib/voice-host";

export default function VoiceChoice(props: { host: ReturnType<typeof createVoiceHost> }) {
  return <Show when={props.host.choice()}>{(choice) => <section class="voice-choice" role="region" aria-label="Turn on voice">
    <strong>Voice is off</strong>
    <p>Choose where your speech goes. This saves the choice for your devices and starts voice here.</p>
    <Show when={choice().key}>
      <p class="field-help">OpenRouter and its speech providers receive your audio and text for spoken replies. Your API key is billed for speech.</p>
      <button type="button" class="btn btn-primary" disabled={choice().busy} onClick={() => void props.host.choose("openrouter")}>Use OpenRouter (your key)</button>
    </Show>
    <p class="field-help">This device needs offline speech. Your server may need to download speech files.</p>
    <div class="voice-choice-private">
      <button type="button" class="btn" disabled={choice().busy} onClick={() => void props.host.choose("device")}>On this device</button>
      <button type="button" class="btn" disabled={choice().busy} onClick={() => void props.host.choose("server")}>On my server</button>
      <button type="button" class="btn btn-ghost" disabled={choice().busy} onClick={props.host.stop}>Not now</button>
    </div>
    <Show when={choice().error}><p class="form-error" role="alert">{choice().error}</p></Show>
  </section>}</Show>;
}
