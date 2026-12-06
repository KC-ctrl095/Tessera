import type { VoiceConfig } from "../../proto/VoiceConfig";
import type { SpeechAudio } from "../../proto/SpeechAudio";
import { api, type SessionState, type StreamState } from "../store";
import { compose, echo, idle, Pauses, sentence, spoken, type View } from "./flow";
import { listen, playback, support, type Input, type Playback } from "./engines";

export interface Callbacks {
  view(v: View): void;
  draft(text: string): void;
  send(text: string, conversation: boolean): Promise<void>;
  interrupt(): void;
  error(error: unknown): void;
}
type Step = { consumed: string; muted: boolean };
type Line = { text: string; step: Step };

const wordsFrom = (content: StreamState["content"]) => content.flatMap(p => p?.type === "text" ? [p.text] : []).join("\n");
const hasCall = (content: StreamState["content"]) => content.some(p => p?.type === "tool_call");
const newStep = (): Step => ({ consumed: "", muted: false });
export class Conversation {
  private generation = 0;
  private input?: Input;
  private inputAbort?: AbortController;
  private output?: Playback;
  private outputAbort?: AbortController;
  private partialAbort?: AbortController;
  private timer?: ReturnType<typeof setInterval>;
  private cfg?: VoiceConfig;
  private view = idle();
  private pauses = new Pauses();
  private deviceListen = false;
  private deviceSpeak = false;
  private queue: Line[] = [];
  private activeLine?: Line;
  private stream?: StreamState;
  private step?: Step;
  private playing = false;
  private outputGeneration = 0;
  private spokenWords = "";
  private spokenAt = 0;
  private turnBusy = false;
  private seq = 0;
  private finishTimer?: ReturnType<typeof setTimeout>;
  private prefix = "";
  private suffix = "";
  private confirmed = "";
  private latest = "";
  private finalizing = false;
  private partialAt = 0;
  private partialBusy = false;
  private audioGeneration = 0;
  private finishing = false;
  private suppressed = false;
  constructor(private cb: Callbacks) {}
  private audible = false;
  private echoUntil = 0;
  private startedSpeech = false;
  private quietTimer?: ReturnType<typeof setTimeout>;
  private cueGiven = false;
  private readyPhase() { return this.playing && this.audible ? "speaking" : this.turnBusy || this.playing ? "waiting" : "listening"; }
  private prepared?: { line: Line; abort: AbortController; work: Promise<SpeechAudio> };
  private show(phase: View["phase"], note = "") { this.view = { ...this.view, phase, note }; this.cb.view(this.view); }
  private valid(gen: number) { return gen === this.generation && this.view.phase !== "idle"; }
  private fail(e: unknown) { this.stop(); this.cb.error(e); }

  async start(conversation: boolean, snapshot?: SessionState, prefix = "", suffix = "") {
    this.stop();
    this.inputAbort = new AbortController();
    const gen = ++this.generation;
    this.view = { ...idle(), phase: "starting", conversation, note: "Starting microphone…" }; this.cb.view(this.view);
    this.deviceListen = this.deviceSpeak = this.suppressed = false;
    this.prefix = prefix; this.suffix = suffix; this.confirmed = this.latest = "";
    this.seq = snapshot?.entries.at(-1)?.seq ?? 0;
    this.stream = snapshot?.streaming ?? undefined;
    this.turnBusy = !!snapshot && !["idle", "error", "interrupted"].includes(snapshot.info.status);
    this.suppressed = this.turnBusy; this.cueGiven = false;
    try {
      this.cfg = await api.getVoice();
      if (!this.valid(gen)) return;
      const engine = this.cfg.engine || (this.cfg.enabled ? "service" : "off");
      if (engine === "off") throw new Error("Voice is off. Turn it on in Settings → Web & voice.");
      if (engine === "openai" && !this.cfg.openai_key) throw new Error("Save your OpenAI API key in Passwords & keys before choosing OpenAI voice.");
      if (engine === "openrouter" && !this.cfg.openrouter_key) throw new Error("Save your OpenRouter API key in Passwords & keys before choosing OpenRouter voice.");
      const language = this.language();
      const local = engine === "auto" || engine === "device" || (engine === "service" && conversation) ? await support(language, this.inputAbort?.signal) : { listen: false, speak: false };
      if (!this.valid(gen)) return;
      this.deviceListen = (engine === "auto" || engine === "device") && local.listen;
      this.deviceSpeak = (engine === "auto" || engine === "device" || engine === "service") && local.speak;
      if (engine === "device" && (!this.deviceListen || (conversation && !this.deviceSpeak))) throw new Error("This device has no private speech engine for this language. Install an offline voice, or choose Automatic / On my server.");
      const serverListen = !this.deviceListen && ["auto", "server"].includes(engine);
      const serverSpeak = conversation && !this.deviceSpeak && ["auto", "server", "service"].includes(engine);
      if (this.cfg.server && ((serverListen && !this.cfg.server.listen) || (serverSpeak && !this.cfg.server.speak))) {
        this.show("starting", "Downloading private speech engines…");
        this.cfg = await api.installVoice();
        const deadline = Date.now() + 15 * 60_000;
        while (this.valid(gen) && Date.now() < deadline) {
          const s = this.cfg.server;
          if (s?.state === "failed" || s?.state === "unsupported") throw new Error(s.error || "Speech engines aren't available on this server.");
          if ((!serverListen || s?.listen) && (!serverSpeak || s?.speak) && s?.state !== "installing") break;
          await new Promise((r) => setTimeout(r, 700));
          if (!this.valid(gen)) return;
          this.cfg = await api.getVoice();
          if (!this.valid(gen)) return;
          if (this.cfg.engine !== engine) throw new Error("Voice settings changed. Tap voice to start again.");
          this.show("starting", `Downloading private speech engines… ${Math.round((this.cfg.server?.done_bytes ?? 0) / 1048576)} MB`);
        }
        if (Date.now() >= deadline) throw new Error("The speech download is taking too long. Try again in Settings → Web & voice.");
      }
      if (!this.valid(gen)) return;
      this.output = playback(language, this.deviceSpeak);
      const signal = this.inputAbort?.signal;
      if (!signal || signal.aborted) return;
      const input = await listen(language, this.deviceListen, (text, final) => this.words(text, final, gen), (e) => { if (this.valid(gen)) this.fail(e); }, signal);
      if (!this.valid(gen)) { input.cancel(); return; }
      this.input = input;
      if (conversation) {
        try { await input.recorder?.cue?.(); navigator.vibrate?.(20); } catch { /* optional listening cue */ }
        if (!this.valid(gen)) return;
      }
      this.show("listening");
      this.timer = setInterval(() => this.tick(gen), 80);
      if (this.finishing) { const send = this.sendAfter; this.finishing = false; this.finish(send); }
    } catch (e) { if (this.valid(gen)) this.fail(e); }
  }
  private language() { const lang = this.cfg?.language; return lang ? (lang.includes("-") ? lang : lang === "en" ? "en-US" : lang) : navigator.language || "en-US"; }
  private composed(text: string) { return compose(this.prefix, text, this.suffix); }
  private draft(text: string) { this.cb.draft(this.composed(text)); }
  private words(text: string, final: boolean, gen: number) {
    if (!this.valid(gen) || !text) return;
    if (this.view.conversation) {
      if (echo(text, this.spokenWords) && (this.playing || Date.now() - this.spokenAt < 1400)) return;
      if (!this.suppressed && (this.playing || this.turnBusy)) this.barge();
      this.latest = text; this.draft(text);
      if (final && !this.finalizing && /[\p{L}\p{N}]/u.test(text)) void this.send(text, gen);
    } else {
      this.latest = `${this.confirmed}${this.confirmed ? " " : ""}${text}`;
      this.draft(this.latest);
      if (final) { this.confirmed = this.latest; this.finishDevice(gen); }
    }
  }
  private tick(gen: number) {
    if (!this.valid(gen)) return;
    const recorder = this.input?.recorder;
    if (!recorder || this.finalizing) return;
    const now = Date.now(), level = recorder.level();
    if (!this.view.conversation && now - recorder.startedAt >= 120_000) { this.finish(); return; }
    this.view.level = level; this.cb.view({ ...this.view });
    const vad = this.pauses.tick(level, now, this.audible || now < this.echoUntil);
    if (this.playing || now < this.echoUntil) {
      // Keep the onset of an interruption across sentences and at the playback
      // tail. Don't transcribe playback alone, even to check for an echo.
      if (vad.interrupt) this.barge(true);
      else if (!this.finalizing && !this.pauses.heard) recorder.reset(380);
      else if (vad.finish || vad.discard) { this.pauses.reset(); recorder.reset(380); }
      return;
    }
    if (this.view.conversation && vad.finish) { void this.transcribe(gen); return; }
    if (this.view.conversation && vad.discard) this.pauses.reset();
    if (!this.pauses.heard) recorder.reset(380);
    // Live words only on a fast, private server; never duplicate paid requests.
    if (this.cfg?.server?.live && ["auto", "server"].includes(this.cfg.engine) && this.pauses.hasSpeech && now - this.pauses.speechAt > 2500 && !this.partialBusy && now - this.partialAt > 2500) {
      this.partialBusy = true; this.partialAt = now;
      const clip = recorder.snapshot(), audioGen = this.audioGeneration;
      const abort = this.partialAbort = new AbortController();
      void api.transcribe(clip.audio, clip.mime, "server", true, abort.signal, this.cfg?.language || navigator.language).then((r) => {
        if (this.valid(gen) && audioGen === this.audioGeneration && !this.finalizing && r.text.trim()) { this.latest = r.text; this.draft(r.text); }
      }).catch(() => {}).finally(() => { if (this.partialAbort === abort) { this.partialBusy = false; this.partialAbort = undefined; } });
    }
  }
  finish(send = false) {
    if (this.view.phase === "starting") { this.finishing = true; this.sendAfter = send; return; }
    if (this.view.phase === "idle" || this.finalizing) return;
    this.sendAfter = send;
    if (this.input?.recorder) void this.transcribe(this.generation);
    else {
      this.finalizing = true;
      const gen = this.generation;
      // The recognizer may already have delivered its last final result.
      this.finishTimer = setTimeout(() => this.finishDevice(gen), 1200);
      this.input?.finish();
    }
  }
  private finishDevice(gen: number) {
    if (!this.valid(gen) || !this.finalizing) return;
    const send = !this.view.conversation && this.sendAfter && !!this.confirmed.trim();
    const text = this.composed(this.confirmed);
    this.stop();
    if (send) void this.cb.send(text, false).catch(this.cb.error);
  }
  private sendAfter = false;
  private async transcribe(gen: number) {
    const recorder = this.input?.recorder;
    if (!recorder || this.finalizing || !this.valid(gen)) return;
    this.partialAbort?.abort(); this.partialAbort = undefined; this.partialBusy = false;
    this.finalizing = true; this.audioGeneration++;
    this.show("sending", "Turning speech into text…");
    this.pauses.reset();
    try {
      // Dictation is finished before even starting a slow server request.
      // Conversation alone keeps capture open to allow interruptions.
      const clip = this.view.conversation ? recorder.snapshot() : await recorder.stop();
      if (!this.valid(gen)) return;
      if (this.view.conversation) recorder.reset();
      const engine = this.cfg?.engine;
      const r = clip.ms >= 350 ? await api.transcribe(clip.audio, clip.mime, engine === "auto" ? "server" : engine || "service", false, this.inputAbort?.signal, this.cfg?.language || navigator.language) : { text: "" };
      if (!this.valid(gen)) return;
      this.finalizing = false;
      const text = r.text.trim();
      if (this.view.conversation) {
        if (/[\p{L}\p{N}]/u.test(text) && !(echo(text, this.spokenWords) && (this.playing || Date.now() - this.spokenAt < 3000))) {
          if (!this.suppressed && (this.playing || this.turnBusy)) this.barge();
          this.draft(text); await this.send(text, gen);
        } else { if (this.latest) this.draft(""); this.latest = ""; this.show(this.readyPhase()); }
      } else {
        const send = this.sendAfter;
        if (text) this.draft(text);
        const full = this.composed(text);
        this.stop();
        if (send && text) await this.cb.send(full, false);
      }
    } catch (e) { if (this.valid(gen)) this.fail(e); }
  }
  private async send(text: string, gen: number) {
    this.finalizing = true;
    this.show("sending");
    this.spokenWords = "";
    this.queue = []; this.suppressed = false; this.cueGiven = false;
    try {
      await this.cb.send(this.composed(text), true);
      if (this.valid(gen)) { this.prefix = this.suffix = ""; this.latest = ""; this.finalizing = false; if (this.view.phase === "sending") this.show(this.readyPhase() === "listening" ? "waiting" : this.readyPhase()); }
    } catch (e) { if (this.valid(gen)) this.fail(e); }
  }
  interrupt() { if (this.playing || this.turnBusy) this.barge(); }
  private barge(keepSpeech = false) {
    this.suppressed = true;
    const wasBusy = this.turnBusy;
    this.outputAbort?.abort(); this.outputAbort = undefined;
    this.prepared?.abort.abort(); this.prepared = undefined;
    this.audible = false; this.echoUntil = 0;
    clearTimeout(this.quietTimer); this.quietTimer = undefined;
    if (!keepSpeech) { this.pauses.reset(); this.input?.recorder?.reset(650); }
    this.outputGeneration++; this.output?.cancel(); this.queue = []; this.playing = false;
    this.activeLine = undefined; this.step = undefined;
    if (wasBusy) this.cb.interrupt();
    this.turnBusy = false;
    this.show("listening");
  }
  update(s?: SessionState) {
    if (!s || !this.view.conversation || this.view.phase === "idle" || this.view.phase === "starting") return;
    this.turnBusy = !["idle", "error", "interrupted"].includes(s.info.status);
    const stream = s.streaming ?? undefined;
    if (this.suppressed) { this.stream = stream; this.seq = s.entries.at(-1)?.seq ?? this.seq; return; }
    const working = Object.keys(s.running).length > 0;
    if (working && !this.cueGiven && !this.quietTimer) {
      this.quietTimer = setTimeout(() => {
        this.quietTimer = undefined;
        if (!this.playing && !this.finalizing && !this.pauses.heard && this.turnBusy && !this.suppressed) {
          this.cueGiven = true;
          void this.input?.recorder?.cue?.(false).catch(() => {});
        }
      }, 5000);
    } else if (!working) { clearTimeout(this.quietTimer); this.quietTimer = undefined; }
    // Read only the new tail, not all of a long chat's history on each delta.
    const fresh = [];
    for (let i = s.entries.length - 1; i >= 0 && s.entries[i].seq > this.seq; i--) fresh.push(s.entries[i]);
    for (const entry of fresh.reverse()) {
      this.seq = entry.seq;
      if (entry.kind !== "assistant") continue;
      // Native steps end their stream before committing the entry. Keep the
      // cursor across that gap, including when calls only appear at commit.
      const step = this.step ?? newStep();
      this.step = undefined;
      if (entry.stop === "aborted" || entry.stop === "error" || entry.stop === "tool_use" || hasCall(entry.content)) this.mute(step);
      else this.feed(step, wordsFrom(entry.content), true);
    }
    if (stream && stream !== this.stream) {
      // A retry can replace a stream without a committed answer.
      if (this.step) this.mute(this.step);
      this.stream = stream;
      this.step = stream.ended ? undefined : newStep();
    }
    if (stream && this.step) {
      if (hasCall(stream.content)) this.mute(this.step);
      // Only a commit flushes the incomplete tail. StreamEnded also happens on retries.
      else if (!stream.ended) this.feed(this.step, wordsFrom(stream.content), false);
    }
    void this.drain();
    this.prepare();
    if (!this.turnBusy && !this.playing && !this.queue.length && !this.finalizing) this.show("listening");
  }
  private feed(step: Step, text: string, final: boolean) {
    if (step.muted) return;
    const prefix = step.consumed.trimEnd();
    if (prefix && !text.startsWith(prefix)) return; // A rewritten step must not replay its lead-in.
    let used = text.startsWith(step.consumed) ? step.consumed.length : prefix.length;
    let part;
    while ((part = sentence(text.slice(used), final))) {
      used += part.used;
      const words = spoken(part.text);
      if (words) this.queue.push({ text: words, step });
    }
    step.consumed = text.slice(0, used);
  }
  private mute(step: Step) {
    if (step.muted) return;
    step.muted = true;
    this.queue = this.queue.filter(line => line.step !== step);
    if (this.prepared?.line.step === step) {
      this.prepared.abort.abort(); this.prepared = undefined;
    }
    if (this.activeLine?.step === step && !this.audible) {
      // Invalidate even a synthesizer or player that completes after cancellation.
      this.outputGeneration++;
      this.outputAbort?.abort(); this.outputAbort = undefined;
      this.output?.cancel(); this.activeLine = undefined; this.playing = false;
    }
  }
  private prepare() {
    if (this.deviceSpeak || !this.audible || this.prepared || !this.queue.length) return;
    const abort = new AbortController(), line = this.queue[0];
    const work = api.speak(line.text, this.speechEngine(), abort.signal);
    // A rejected lookahead is handled when consumed, not as an unhandled promise.
    void work.catch(() => {});
    this.prepared = { line, abort, work };
  }
  private speechEngine() { const e = this.cfg?.engine; return e === "auto" || e === "service" || !e ? "server" : e; }
  private async drain() {
    if (this.playing || !this.queue.length || !this.output) return;
    this.playing = true;
    const gen = this.generation, outGen = this.outputGeneration;
    try {
      while (this.queue.length && this.valid(gen) && outGen === this.outputGeneration) {
        const line = this.activeLine = this.queue.shift()!;
        const { text } = line;
        if (!this.audible && this.view.phase !== "speaking") this.show("waiting");
        const ready = this.prepared; this.prepared = undefined;
        const abort = this.outputAbort = ready?.abort ?? new AbortController();
        const audio = this.deviceSpeak ? undefined : ready ? await ready.work : await api.speak(text, this.speechEngine(), abort.signal);
        if (!this.valid(gen) || outGen !== this.outputGeneration) return;
        await this.output.play(text, audio, () => {
          if (!this.valid(gen) || outGen !== this.outputGeneration || this.audible) return;
          this.spokenWords = this.spokenWords ? `${this.spokenWords} ${text}`.slice(-1200) : text;
          this.spokenAt = Date.now();
          if (!this.startedSpeech) { this.startedSpeech = true; if (!this.pauses.heard) this.input?.recorder?.reset(380); }
          this.audible = true;
          this.show("speaking");
          this.prepare(); // At most one sentence ahead, while this audio is playing.
        });
        if (!this.valid(gen) || outGen !== this.outputGeneration) return;
        this.activeLine = undefined; this.outputAbort = undefined; this.audible = false;
      }
      if (this.valid(gen) && outGen === this.outputGeneration) {
        this.playing = false; this.show(this.turnBusy ? "waiting" : "listening"); this.spokenAt = Date.now();
        this.echoUntil = Date.now() + 250;
        this.startedSpeech = false;
        if (!this.pauses.heard) this.input?.recorder?.reset(380);
      }
    } catch (e) { if (this.valid(gen) && outGen === this.outputGeneration) this.fail(e); }
  }
  stop() {
    this.generation++; this.outputGeneration++; this.audioGeneration++; clearInterval(this.timer); this.timer = undefined;
    clearTimeout(this.finishTimer); this.finishTimer = undefined;
    clearTimeout(this.quietTimer); this.quietTimer = undefined; this.startedSpeech = false;
    this.outputAbort?.abort(); this.outputAbort = undefined;
    this.prepared?.abort.abort(); this.prepared = undefined;
    this.audible = false; this.echoUntil = 0;
    this.partialAbort?.abort(); this.partialAbort = undefined;
    this.inputAbort?.abort(); this.inputAbort = undefined;
    this.input?.cancel(); this.input = undefined; this.output?.cancel(); this.output = undefined;
    this.activeLine = this.step = this.stream = undefined;
    this.queue = []; this.playing = this.finalizing = this.partialBusy = this.finishing = this.sendAfter = false;
    this.pauses.reset(); this.spokenWords = ""; this.partialAt = 0; this.view = idle(); this.cb.view(this.view);
  }
}
