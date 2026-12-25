// Settings → Web & voice: what works now, dictating and talking back, each with
// the one button that gets it going; how it is set up is one step deeper.
import { For, Show, createResource, createSignal, onCleanup, type JSX } from "solid-js";
import type { VoiceConfig } from "../../proto/VoiceConfig";
import { prefs, setPrefs } from "../../lib/prefs";
import { api, setState, state } from "../../lib/store";
import { confirmDialog, errorMessage, openSettings, setSettingsTab, toast } from "../../lib/ui";
import { holdUnsaved } from "../../lib/unsaved";
import { plural } from "../../lib/util";
import { Spinner } from "../icons";
import { Advanced, Card, LoadingBlock, Row, Scope, SwitchRow, pageWaitsFor } from "./kit";
import { android, playback, support } from "../../lib/voice/engines";
import { deviceSpeaks, listensOnDevice, serverMaySpeak, streamsWords } from "../../lib/voice/flow";
import { isAndroidApp } from "../../lib/native";
import { PhoneAssistant } from "./PhoneAssistant";

const choices = [
  ["auto", "Automatic", "Uses offline speech here when available. Otherwise the server listens or speaks. No paid speech service is used."],
  ["device", "On this device", "Needs offline recognition and a voice for your language. It doesn't fall back to a server or cloud speech service."],
  ["server", "On my server", "This server turns your speech into words and reads answers aloud. It doesn't send audio to a speech service."],
  ["openai", "OpenAI (your key)", "Sends audio and text for spoken replies to the OpenAI service configured on your server. It uses a paid API key, not a ChatGPT plan."],
  ["openrouter", "OpenRouter (your key)", "Sends audio and text for spoken replies to OpenRouter and its speech providers. Speech and chat are billed separately."],
  ["off", "Off", "Voice buttons ask you to turn voice on before opening the microphone."],
];
// What Automatic also does in the Android app, said where the sound goes.
const phoneDictation = " In this app, what you dictate into the message box is heard by your own server when it is ready: the sound goes there encrypted and comes back as more accurate words. Voice conversations keep using the phone's own recognizer.";
/** The same in one line, on the row; `about` stands behind Details. */
const short = (id: string) => ({ auto: "This device where it can, else your server. Never a paid service.", device: "Nothing leaves this device.", server: "Never sent to a speech service.",
  openai: "Paid with your API key, not a ChatGPT plan.", openrouter: "Paid with your key, separately from chat.", service: "Sent to the service below.", off: "" })[id];
const about = (id: string) => { const text = choices.find(([choice]) => choice === id)?.[2]; return text && id === "auto" && android() ? text + phoneDictation : text; };
const services = [
  ["local", "Whisper on another machine", "http://127.0.0.1:8080/v1", "whisper-large-v3-turbo"],
  ["groq", "Groq (cloud)", "https://api.groq.com/openai/v1", "whisper-large-v3-turbo"],
  ["openai", "OpenAI (cloud)", "https://api.openai.com/v1", "gpt-4o-mini-transcribe"],
  ["custom", "Another service", "", ""],
];
/** The languages Whisper knows, by name. */
const languages = "af am ar as az ba be bg bn bo br bs ca cs cy da de el en es et eu fa fi fo fr gl gu ha haw he hi hr ht hu hy id is it ja jw ka kk km kn ko la lb ln lo lt lv mg mi mk ml mn mr ms mt my ne nl nn no oc pa pl ps pt ro ru sa sd si sk sl sn so sq sr su sv sw ta te tg th tk tl tr tt uk ur uz vi yi yo yue zh".split(" ");
const languageName = (code: string) => {
  try { return new Intl.DisplayNames("en", { type: "language", fallback: "none" }).of(code); } catch { return undefined; }
};
const languageList = languages.map((code) => [code, languageName(code) ?? code] as const).sort((a, b) => a[1].localeCompare(b[1]));
const routerVoices = ["sarah", "george", "adam", "alice", "bella", "bill", "brian", "callum", "charlie", "chris", "daniel", "eric", "harry", "jessica", "laura", "liam", "lily", "matilda", "river", "roger", "will"];
const voiceName = (voice: string) => voice[0].toUpperCase() + voice.slice(1);
export function VoiceTab() {
  const [cfg, { mutate, refetch }] = createResource(() => api.getVoice());
  pageWaitsFor(() => cfg.loading);
  const timer = setInterval(() => { if (cfg.latest) void refetch(); }, 1500);
  onCleanup(() => clearInterval(timer));
  return <Show when={cfg()} fallback={<LoadingBlock error={cfg.error} />}><VoiceForm initial={cfg()!} status={() => cfg()!} onSaved={mutate} /></Show>;
}
function VoiceForm(props: { initial: VoiceConfig; status: () => VoiceConfig; onSaved: (c: VoiceConfig) => void }) {
  const init = props.initial;
  const modern = !!init.engine;
  const [engine, setEngine] = createSignal(init.engine || (init.enabled ? "service" : "off"));
  const [provider, setProvider] = createSignal(init.provider || "local");
  const [base, setBase] = createSignal(init.base_url);
  const [model, setModel] = createSignal(init.model);
  const [language, setLanguage] = createSignal(init.language);
  const [serverModel, setServerModel] = createSignal(init.server_model || "auto");
  const [serverVoice, setServerVoice] = createSignal(init.server_voice || "");
  const [routerVoice, setRouterVoice] = createSignal(init.openrouter_voice || "sarah");
  const savedEngine = () => props.status().engine || (props.status().enabled ? "service" : "off");
  const [local] = createResource(() => ["auto", "device", "service"].includes(savedEngine())
    && (props.status().language || navigator.language || "en-US"), (lang) => support(lang === "en" ? "en-US" : lang).catch(() => null));
  const cloud = () => savedEngine() === "openai" ? "OpenAI" : "OpenRouter";
  const cloudKey = () => savedEngine() === "openai" ? props.status().openai_key : props.status().openrouter_key;
  /** Where a thing stands, and the one button that gets it going when it doesn't work. */
  interface Part { words: string; warn?: boolean; fix?: [string, () => void] }
  const deeper = (id: string) => () => openSettings({ tab: "web", id });
  const works = (words: string): Part => ({ words: `Works · ${words}` });
  const wait: Part = { words: "Checking this device…" };
  const off: Part = { words: "Off", fix: ["Turn on", () => { setEngine("auto"); void save(); }] };
  const needsKey = (): Part => ({ words: `Needs your ${cloud()} key`, warn: true, fix: ["Add the key", () => setSettingsTab("secrets")] });
  const byServer = (direction: "listen" | "speak"): Part => {
    const status = props.status().server;
    if (!status) return { words: "This server doesn't say whether it works" };
    if (status[direction]) return works(direction === "listen" ? "this server" : `${status.voices?.find((v) => v.id === status.voice)?.label || "server voice"}, this server`);
    if (status.state === "unsupported" || status.preparation === "unsupported") return { words: "This server can't do it", warn: true, fix: ["Choose another way", deeper("voice-route")] };
    if (status.state === "installing") return { words: prepAnswer() };
    if (status.state === "ready" && direction === "speak") return { words: "Needs a voice", warn: true, fix: ["Choose a voice", deeper("voice-server-reply")] };
    return props.status().prepare_in_background === false || prepAnswer() === "Off"
      ? { words: "Needs speech files on this server", warn: true, fix: ["Get them", () => void setPreparation(true)] }
      : { words: prepAnswer(), warn: true, fix: ["Try again", () => void install()] };
  };
  // The same choice the microphone makes (see listensOnDevice): Automatic in
  // the Android app sends dictation to a server that is ready for it.
  const dictationOnServer = () => {
    const status = props.status(), language = status.language || navigator.language || "en-US";
    return !listensOnDevice(savedEngine(), !!local()?.listen, { android: android(), conversation: false, server: !!status.server?.listen && streamsWords(status, language), connected: state.ready });
  };
  const listening = (): Part => {
    switch (savedEngine()) {
      case "off": return off;
      case "server": return byServer("listen");
      case "openai": case "openrouter": return cloudKey() ? works(`${cloud()}, paid with your key`) : needsKey();
      case "service": {
        // A preset name does not prove where a manually edited address sends speech.
        let host = "";
        try { host = new URL(props.status().base_url).hostname; } catch { /* An older server may not report it. */ }
        return host ? { words: `Sent to ${host}` } : { words: "Needs the service's address", warn: true, fix: ["Set it up", deeper("voice-service")] };
      }
      default: return local.loading ? wait
        : local()?.listen ? works(dictationOnServer() ? "this server, conversations on this device" : "this device")
        : savedEngine() === "device" ? { words: "This device can't do it offline", warn: true, fix: ["Choose another way", deeper("voice-route")] } : byServer("listen");
    }
  };
  const speaking = (): Part => {
    if (savedEngine() === "off") return { words: "Off" };
    if (props.status().talk === "standard") return { words: "Needs a voice", warn: true, fix: ["Choose a voice", deeper("voice-server-reply")] };
    if (props.status().talk === "preparing") return { words: "Getting a natural voice ready…" };
    switch (savedEngine()) {
      case "server": return byServer("speak");
      case "openai": return cloudKey() ? works("Alloy, OpenAI") : needsKey();
      case "openrouter": return cloudKey() ? works(`${voiceName(props.status().openrouter_voice || "sarah")}, OpenRouter`) : needsKey();
      default: return local.loading ? wait
        : local() && deviceSpeaks(savedEngine(), local()!, serverMaySpeak(props.status().server)) ? works(`${local()!.voice || "offline voice"}, this device`)
        : savedEngine() === "device" ? { words: "No offline voice on this device", warn: true, fix: ["Choose another way", deeper("voice-route")] } : byServer("speak");
    }
  };
  const PartRow = (part: { id: string; title: string; is: Part; details?: JSX.Element }) => (
    <Row id={part.id} title={part.title} details={part.details}
      help={<span class="voice-state" classList={{ "warn-text": part.is.warn }} role="status">{part.is.words}</span>}>
      {/* One button while one is needed; two rows never offer the same one. */}
      <Show when={part.is.fix}>
        {(fix) => <button type="button" class="btn" disabled={busy() || checking() || savingPrep()} onClick={() => fix()[1]()}>{fix()[0]}</button>}
      </Show>
    </Row>
  );
  const [previewing, setPreviewing] = createSignal(false);
  let previewAbort: AbortController | undefined;
  const output = playback("en-US", false);
  const stopPreview = () => { previewAbort?.abort(); previewAbort = undefined; output.cancel(); setPreviewing(false); };
  onCleanup(stopPreview);
  const [keep, setKeep] = createSignal(!!init.keep_audio);
  const [key, setKey] = createSignal("");
  const [hasKey, setHasKey] = createSignal(init.has_key);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const server = () => props.status().server;
  const [savingPrep, setSavingPrep] = createSignal(false);
  const prepTitle = "Get voice ready in the background";
  const mb = (n: number) => Math.round(n / 1_000_000);
  const needsServer = () => ["auto", "server", "service"].includes(props.status().engine);
  const prepAnswer = () => {
    if (!needsServer() && props.status().engine !== "off") return "Not needed for this choice";
    const status = server();
    if (!status) return "Unavailable";
    const prep = status.preparation;
    if (props.status().engine === "off" || prep === "off" || (status.state !== "installing" && props.status().prepare_in_background === false)) return "Off";
    if (prep === "low_disk") return "Waiting: not enough free space";
    if (prep === "metered") return "Waiting: metered connection";
    if (prep === "offline") return "Waiting: no connection to the download source";
    if (prep === "failed" || status.state === "failed") return "Couldn't get voice ready";
    if (prep === "unsupported" || status.state === "unsupported") return "Unavailable on this server";
    if (prep === "ready" || status.state === "ready") return "Ready";
    if (status.state === "installing") return status.total_bytes
      ? `Getting ready: ${mb(status.done_bytes)} of ${mb(status.total_bytes)} MB` : "Getting ready…";
    if (props.status().prepare_in_background === false) return "Off";
    return props.status().prepare_in_background === undefined ? "Not downloaded" : "Getting ready…";
  };
  const setPreparation = async (value: boolean) => {
    setSavingPrep(true); setError("");
    try { props.onSaved(await api.saveVoice({ ...props.status(), prepare_in_background: value }, null)); }
    catch (e) { setError(errorMessage(e)); }
    finally { setSavingPrep(false); }
  };
  const form = () => JSON.stringify([engine(), provider(), base().trim(), model().trim(), language().trim(), serverModel(), serverVoice(), routerVoice(), keep()]);
  const [kept, setKept] = createSignal(form());
  const dirty = () => form() !== kept() || key().trim() !== "";
  holdUnsaved(dirty);
  const save = async (e?: Event) => {
    e?.preventDefault(); setError("");
    if (engine() === "openai" && !props.status().openai_key) { setError("Save your OpenAI API key in Passwords & keys as OPENAI_API_KEY, or add OpenAI under Models. A ChatGPT sign-in does not pay for speech."); return; }
    if (engine() === "openrouter" && !props.status().openrouter_key) { setError("Save your OpenRouter API key in Passwords & keys as OPENROUTER_API_KEY, or add the official OpenRouter service under Models."); return; }
    if (engine() === "service" && (!/^https?:\/\//.test(base()) || !model().trim())) { setError("Enter the service's address and speech model."); return; }
    if (engine() === "service" && ["groq", "openai"].includes(provider()) && !hasKey() && !key().trim()) { setError("Paste the API key for the transcription service."); return; }
    const submitted = form(), submittedKey = key();
    setBusy(true);
    try {
      const config = { ...props.status(), prepare_in_background: undefined, engine: engine(), enabled: engine() === "service", provider: provider(), base_url: base().trim(), model: model().trim(), language: language().trim(), server_model: serverModel(), server_voice: serverVoice(), openrouter_voice: routerVoice(), keep_audio: keep() };
      const saved = await api.saveVoice(config, submittedKey.trim() || null);
      props.onSaved(saved); setHasKey(saved.has_key); if (key() === submittedKey) setKey(""); setKept(submitted);
      try { setState("server", await api.hello()); } catch {
        if (state.server) setState("server", { voice_engine: saved.engine, voice: saved.enabled, voice_talk: saved.talk ? saved.talk === "offered" : undefined });
      }
      toast({ level: "success", message: saved.engine === "off" ? "Voice turned off" : "Voice settings saved", timeout: 2200 });
      return saved;
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  };
  const install = async () => {
    setChecking(true); setError("");
    try { props.onSaved(await api.installVoice()); } catch (e) { setError(errorMessage(e)); } finally { setChecking(false); }
  };
  const [checking, setChecking] = createSignal(false);
  const [deleting, setDeleting] = createSignal(false);
  const removeRecordings = async () => {
    const count = props.status().kept;
    if (!count || !await confirmDialog({ title: `Delete ${count} saved ${count === 1 ? "recording" : "recordings"}?`,
      body: "This permanently deletes all recordings saved on this server. Chat text and copies held by other services are not deleted.",
      confirmLabel: "Delete recordings", danger: true })) return;
    setDeleting(true); setError("");
    try { props.onSaved(await api.deleteVoiceRecordings()); }
    catch (e) { setError(errorMessage(e)); }
    finally { setDeleting(false); }
  };
  const preview = async () => {
    if (previewing()) { stopPreview(); return; }
    const abort = previewAbort = new AbortController();
    setPreviewing(true); setError("");
    try {
      if (savedEngine() !== "openrouter" || !props.status().openrouter_key) return;
      const audio = await api.speak("Hello there. What would you like to do today?", "openrouter", abort.signal);
      if (!abort.signal.aborted) await output.play("", audio);
    } catch (e) { if (!abort.signal.aborted) setError(errorMessage(e)); }
    finally { if (previewAbort === abort) { previewAbort = undefined; setPreviewing(false); } }
  };
  return (
    <form class="stack media-voice" onSubmit={save}>
      <Card>
        <PartRow id="voice-recognition" title="Dictation" is={listening()}
          details={<p>{about(savedEngine()) || "This server sends audio to your chosen transcription service. A cloud service may charge you."} Words you send still go to your chat model.</p>} />
        <PartRow id="voice-reply" title="Talking back" is={speaking()} />
        <Show when={savedEngine() === "openrouter" && props.status().openrouter_key}>
          <Row title="Hear the saved voice" help="One short sentence, charged to your key.">
            <button type="button" class="btn" data-voice-preview disabled={busy()} onClick={() => void preview()}>{previewing() ? "Stop" : "Play"}</button>
          </Row>
        </Show>
        <Show when={modern}>
          <SwitchRow id="voice-recordings" title="Save audio on this server?" checked={keep()}
            help={props.status().kept > 0 ? plural(props.status().kept, "recording", "recordings") + " saved" : "What you say, as sound."}
            details={<p>Also clips it sends on to a speech service, never audio handled on your device. They are kept under <code>voice/recordings</code> on this server. Turning this off doesn't delete them.</p>}
            onChange={setKeep} />
          <Show when={props.status().kept > 0}>
            <button type="button" class="btn voice-delete" disabled={deleting()} onClick={() => void removeRecordings()}>
              Delete {props.status().kept} saved {props.status().kept === 1 ? "recording" : "recordings"}
            </button>
          </Show>
        </Show>
      </Card>
      <Advanced label="More voice settings" openFor={["voice-route", "voice-language", "voice-server-model", "voice-server-reply", "voice-cloud-reply", "voice-service", "voice-review", "set-voice-preparation", "set-phone-assistant"]}>
        <Show when={!modern}><p class="field-help warn-note">This server only supports dictation with a transcription service. Update it for offline speech and spoken replies.</p></Show>
        <Card>
          <Row id="voice-route" title="Where speech is handled" help={short(engine())} details={<p>{about(engine()) || "Audio goes from this server to the service below. That service may charge you. Replies use an offline device voice or the server's voice."}</p>}>
            <select class="input" aria-label="Where speech is handled" value={engine()} onChange={(e) => { stopPreview(); setEngine(e.currentTarget.value); }}>
              <For each={choices.filter(([id]) => (modern || id === "off") && (id !== "openrouter" || "openrouter_key" in init))}>{([id, label]) => <option value={id}>{label}</option>}</For>
              <option value="service">Another transcription service</option>
            </select>
          </Row>
          <Show when={engine() === "openrouter"}>
            <Row id="voice-cloud-reply" title="OpenRouter voice"
              help={props.status().openrouter_key ? "Made by AI, not a person." : <span class="warn-text">Needs your OpenRouter key, in Models or Passwords & keys.</span>}>
              <select class="input" aria-label="OpenRouter voice" value={routerVoice()} onChange={(e) => { stopPreview(); setRouterVoice(e.currentTarget.value); }}><For each={routerVoices}>{(voice) => <option value={voice}>{voiceName(voice)}</option>}</For></select>
            </Row>
          </Show>
          <Show when={engine() === "openai" && !props.status().openai_key}>
            <p class="field-help warn-note">Needs your OpenAI API key, in Models or Passwords & keys.</p>
          </Show>
          <Show when={engine() === "service"}>
            <Row id="voice-service" col title="Transcription service" help="Turns speech into words. It doesn't talk back."
              details={<p>An OpenAI-compatible <code>/audio/transcriptions</code> service. Its key is stored on this server and sent to the service. Use HTTPS outside your own network.</p>}>
              <label class="field"><span class="field-label">Service</span><select class="input" aria-label="Transcription service" value={provider()} onChange={(e) => { const p = services.find(([id]) => id === e.currentTarget.value)!; setProvider(p[0]); setBase(p[2]); setModel(p[3]); }}><For each={services}>{([id, label]) => <option value={id}>{label}</option>}</For></select></label>
              <label class="field"><span class="field-label">Address</span><input class="input mono" value={base()} onInput={(e) => setBase(e.currentTarget.value)} placeholder="http://127.0.0.1:8080/v1" /></label>
              <label class="field"><span class="field-label">Model</span><input class="input mono" value={model()} onInput={(e) => setModel(e.currentTarget.value)} /></label>
              <label class="field"><span class="field-label">API key <span class="opt">if required</span></span><input class="input mono" type="password" value={key()} onInput={(e) => setKey(e.currentTarget.value)} placeholder={hasKey() ? "Key saved (never shown again)" : "Paste your service key"} autocomplete="off" /></label>
            </Row>
          </Show>
          <Show when={engine() !== "off"}>
            <Row id="voice-language" title="Speech language">
              <select class="input" aria-label="Speech language" value={language()} onChange={(e) => setLanguage(e.currentTarget.value)}>
                <option value="">Same as this device ({languageName(navigator.language || "en-US") ?? navigator.language})</option>
                {/* What an older version let someone type stays theirs until they choose another. */}
                <Show when={language() && !languages.includes(language())}><option value={language()}>{languageName(language()) ?? `“${language()}”, not a language`}</option></Show>
                <For each={languageList}>{([code, name]) => <option value={code}>{name}</option>}</For>
              </select>
            </Row>
            <Show when={modern}>
              <Row id="voice-server-model" title="Server's speech model" help="How this server recognizes speech.">
                <select class="input" aria-label="Server's speech model" value={serverModel()} onChange={(e) => setServerModel(e.currentTarget.value)}><option value="auto">Automatic for this server</option><option value="tiny">Tiny, faster on older computers</option><option value="base">Base, more accurate</option></select>
              </Row>
              <Row id="voice-server-reply" title="Server's voice" help="When this server reads replies aloud.">
                <select class="input" aria-label="Server's voice" value={serverVoice()} onChange={(e) => setServerVoice(e.currentTarget.value)}><option value="">Choose by language</option><For each={server()?.voices}>{(v) => <option value={v.id}>{v.label}{v.installed ? " · downloaded" : ""}</option>}</For></select>
              </Row>
            </Show>
          </Show>
          <Show when={modern && server()}>
            <SwitchRow id="set-voice-preparation" title={prepTitle} help={prepAnswer()}
              checked={props.status().prepare_in_background === true && needsServer()}
              disabled={busy() || checking() || !needsServer() || props.status().prepare_in_background === undefined}
              saving={savingPrep()} onChange={(on) => void setPreparation(on)} details={<>
                <p>Downloads speech files for this server. It doesn't open the microphone, and no speech is uploaded. Whisper and Piper let your server recognize speech and speak back, Vosk shows words as you talk.</p>
                <p>They come from official releases on GitHub, Hugging Face and the Vosk site, are checked, and are kept in your server's data folder under <code>voice/</code>.</p>
                <Show when={server()?.total_bytes || server()?.download_bytes}>{(size) => <p>About {mb(size())} MB for this server and its saved language and voice.</p>}</Show>
                <Show when={server()?.error}><p>{server()?.error}</p></Show>
                <button type="button" class="btn" disabled={checking() || busy() || savingPrep() || !needsServer() || server()?.state === "installing"} onClick={() => void install()}>{checking() ? "Checking…" : "Check now"}</button>
              </>} />
          </Show>
        </Card>
        <Scope label="This device" />
        <Card>
          <SwitchRow id="voice-review" title="Review tapped dictation before sending?"
            help="Holding the microphone still sends at once."
            checked={!prefs.voiceAutoSend} onChange={(review) => setPrefs("voiceAutoSend", !review)} />
          <Show when={isAndroidApp}><PhoneAssistant /></Show>
        </Card>
      </Advanced>
      <Show when={error()}><div class="form-error">{error()}</div></Show>
      <Show when={dirty() || busy()}><div class="form-actions sticky-actions"><button type="submit" class="btn btn-primary" disabled={busy() || savingPrep()}><Show when={busy()}><Spinner size={14} /></Show>Save voice settings</button></div></Show>
    </form>
  );
}
