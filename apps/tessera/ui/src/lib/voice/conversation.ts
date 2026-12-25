import type { VoiceConfig } from "../../proto/VoiceConfig";
import { api, type SessionState, type StreamState } from "../store";
import { answerParts, isWorkLeadIn, startsTurn } from "../transcript";
import { isAnswerBookkeeping } from "../tools";
import { isCheckAck, isProtocolEntry, trimAnswerText } from "../completion";
import { browserWords, compose, confirmedWords, deviceSpeaks, Duck, echoLag, idle, lacksLanguage, listensOnDevice, Overlap, pauseLongest, Pauses, personWords, Played, sentence, serverMaySpeak, spoken, streamsWords, wordsNeeded, wordsSpan, type Beside, type View } from "./flow";
import { android, listen, playback, support, type Input, type Playback } from "./engines";
import { phraseLimitMs } from "../voice";
import { LiveListen } from "./live";
import { speakLine, type Speech } from "./speech";

export interface Callbacks {
  inFront(): boolean;
  view(v: View): void;
  draft(text: string): void;
  send(text: string, conversation: boolean): Promise<void>;
  /** The user spoke while a turn was busy. `talking`: over the answer being read out, not over quiet work. */
  interrupt(talking: boolean): void;
  error(error: unknown): void;
  /** The chat the words are for: the server's recognizer reads its names and terms. */
  session?(): string | undefined;
  /** The connection to the server is up. */
  online?(): boolean;
}
type Step = { consumed: string; muted: boolean; heard: number };
type Line = { text: string; step: Step; end: number; started?: boolean; audibleAt?: number };
const afterPause = "Words appear after you pause";
const tapLifetime = 60_000;
const tapAgain = "Voice is ready. Tap the mic to start.";
function waitingFor(prep?: string) {
  if (prep === "low_disk") return "Voice is waiting for free space.";
  if (prep === "metered") return "Voice is waiting for an unmetered connection.";
  if (prep === "offline") return "Voice is waiting for a connection.";
}
// How long after the reply went quiet a room (or a wireless loudspeaker) may still carry it.
const echoRing = 600;
// A held reply goes on when no new words or voice came for this long and
// nothing heard is still being transcribed.
const holdQuiet = 1500;
// Five clear microphone frames are enough to await the final words,
// even if the live recognizer hasn't produced anything yet.
const clearSpeech = 200;
// A line may grow to twice the one before it: its synthesis then has a whole
// line of playback to finish in, so no gap opens between them.
const lineLimit = 300;
// A browser has no meter and reports interim words close to the sound.
const browserLag = 950;
// A system voice can't pause, so a held line is said again. It goes on from
// the sentence it was in, read cautiously (slower than any usual voice, less
// a lead) so that it may repeat a little but never skips words.
const slowVoice = 11 / 1000, voiceLead = 2000;
function sayAgain(line: Line, now: number): Line {
  const reached = line.audibleAt === undefined ? 0 : (now - line.audibleAt - voiceLead) * slowVoice;
  let from = 0;
  for (const m of line.text.matchAll(/[.!?…]["'”’)\]]*\s+(?=\S)/gu)) {
    const start = m.index + m[0].length;
    if (start > reached) break;
    from = start;
  }
  return from ? { text: line.text.slice(from), step: line.step, end: line.end } : line;
}

const wordsFrom = (content: StreamState["content"]) => content.flatMap(p => p?.type === "text" ? [p.text] : []).join("\n");
const hasCall = (content: StreamState["content"]) => content.some(p => p?.type === "tool_call");
const newStep = (): Step => ({ consumed: "", muted: false, heard: 0 });
export class Conversation {
  private generation = 0;
  private input?: Input;
  private inputAbort?: AbortController;
  private output?: Playback;
  private outputAbort?: AbortController;
  private partialAbort?: AbortController;
  private live?: LiveListen;
  private streamFailed = false;
  private warmUntil = 0;
  private endpoint = false;
  private ending?: LiveListen;
  private speechJobs: { words: string; run: (handedOff: () => void) => Promise<void> }[] = [];
  private activeSpeech?: typeof this.speechJobs[number];
  private speechRun?: object;
  private deadline = 0;
  private dictationTimer?: ReturnType<typeof setTimeout>;
  private approval = false;
  // Set while the person may be talking over the reply: its sound is held
  // (paused, or stopped to be said again) and no new line starts.
  private pausedAt?: { time: number; phrase: object };
  private heldLine?: Line;
  private heldSound = false;
  private heldWordsAt = 0;
  private overlap = new Overlap();
  private splitUntil = 0;
  // This record belongs to the sound, not to a decoder or playback state.
  // Only cutting or discarding a phrase starts a new one.
  private phrase = { from: 0, over: false, extra: 0, outside: 0, speech: 0 };
  // What the reply has really played, and when: every echo decision asks it.
  private played = new Played();
  // The reply is lowered while someone may be talking over it, and stops
  // at its spot once the sound has gone on like a voice. Words still decide
  // what happens next: the person's are sent, or the reply goes on.
  private duck = new Duck();
  private softened = false;
  // The present hold began on sound alone, and this reply has had its one.
  private soundHold = false;
  private soundPaused = false;
  // Pauses on sound alone that came to nothing since the person last talked
  // over a reply. After two, the sound in this room is not a person (music,
  // a television): replies are only lowered until words say otherwise.
  private idlePauses = 0;
  private lowerReply(now: number, mic: number, output: number, frame: number) {
    const reply = this.playing && this.pausedAt === undefined && !this.suppressed;
    const soft = reply && this.duck.tick(mic, this.audible ? output : 0, now, frame);
    if (!reply && !this.soundHold) this.duck.rest();
    // A test rig can follow every look and the moments the reply is lowered.
    const note = (globalThis as { __voiceNote?: (kind: string, detail: object) => void }).__voiceNote;
    if (note && reply) note("levels", { mic, out: this.audible ? output : 0, share: this.duck.share, soft });
    if (soft !== this.softened) {
      this.softened = soft; this.output?.soften(soft);
      note?.("duck", { on: soft, mic, out: output, share: this.duck.share });
    }
    if (reply && (this.duck.talking || (this.duck.sustained && !this.input?.recorder?.frames))) {
      this.phrase.extra = now;
      if (this.duck.talking && this.pauseOnSound(now)) note?.("pause", { mic, out: output });
    }
  }
  /** Give a voice room once per reply. Don't keep stopping for sound
   * alone in a room where it repeatedly proves not to be a person. */
  private pauseOnSound(now: number) {
    if (this.soundPaused || this.idlePauses >= 2 || !this.audible || this.approval || !this.output?.duck(true)) return false;
    this.duck.rest();
    this.soundPaused = this.soundHold = true;
    this.pausedAt = { time: now, phrase: this.phrase };
    this.heldWordsAt = now; this.heldSound = true; this.audible = false;
    this.show("paused");
    return true;
  }
  private beside(now: number, final = false): Beside {
    const from = final ? 1 : now - wordsSpan;
    if (this.phrase.extra && this.phrase.extra >= from) return "anywhere";
    if (this.phrase.outside && this.phrase.outside >= from) return "outside";
    return this.deviceListen && !android() ? "unmeasured" : "nowhere";
  }
  private clipJobs = 0;
  private inputLevel = 0;
  private inputLevelAt = 0;
  private timer?: ReturnType<typeof setInterval>;
  private cfg?: VoiceConfig;
  private view = idle();
  private pauses = new Pauses();
  // Skip only the next identical attempt. Android may have installed a
  // language since the last check without changing its support result.
  private missing?: string;
  private deviceAvailable = false;
  private deviceListen = false;
  private deviceSpeak = false;
  private queue: Line[] = [];
  private activeLine?: Line;
  private stream?: StreamState;
  private step?: Step;
  private playing = false;
  private outputGeneration = 0;
  private spokenWords = "";
  private turnBusy = false;
  private seq = 0;
  private after = 0;
  // Once text accompanies a tool, wait for the shared answer rule before
  // speaking any more. Plain replies can still start while streaming.
  private holdAnswer = false;
  private readonly said = new Map<number, Step>();
  // Names the answer to the server's voice: every sentence of one answer,
  // tool runs and all, is one reply there and keeps one voice.
  private reply = "";
  private resetAnswer(after = this.seq) {
    this.after = after;
    this.holdAnswer = false;
    this.said.clear();
  }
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
  constructor(private cb: Callbacks, private fullView = false) {}
  private sounding = false;
  private get audible() { return this.sounding; }
  private set audible(value: boolean) { if (!value && this.sounding) this.played.stop(Date.now()); this.sounding = value; }
  private echoUntil = 0;
  private startedSpeech = false;
  private quietTimer?: ReturnType<typeof setTimeout>;
  private cueGiven = false;
  private readyPhase() { return this.approval ? "approval" : this.pausedAt !== undefined && this.heldSound ? "paused" : this.audible ? "speaking" : this.turnBusy || this.playing ? "waiting" : "listening"; }
  private prepared?: { line: Line; abort: AbortController; work: Promise<Speech> };
  private patch(fields: Partial<View>) { this.view = { ...this.view, ...fields }; this.cb.view(this.view); }
  private show(phase: View["phase"], note = "") {
    if (this.approval) { phase = "approval"; note = "Needs you in the chat"; }
    else if (!note && phase === "listening" && !this.view.muted && (this.streamFailed || (!this.deviceListen && !this.canStream() && !this.privateServer()?.live))) note = afterPause;
    else if (!note && Date.now() < this.splitUntil && phase !== "speaking" && phase !== "paused" && phase !== "idle") note = "Long phrase split. Keep talking.";
    if (phase === this.view.phase && note === this.view.note) return;
    this.view = { ...this.view, phase, note, level: 0 }; this.cb.view(this.view);
  }
  private liveWords(text: string, stable = 0) {
    this.latest = text;
    if (!this.view.conversation) this.draft(text);
    this.view = { ...this.view, live: text ? { settled: text.slice(0, stable), forming: text.slice(stable) } : undefined };
    this.cb.view(this.view);
  }
  private clearWords() {
    this.latest = ""; this.phrase = { from: 0, over: false, extra: 0, outside: 0, speech: 0 };
    this.endpoint = false;
    if (this.view.live) { this.view = { ...this.view, live: undefined }; this.cb.view(this.view); }
  }
  private valid(gen: number) { return gen === this.generation && this.view.phase !== "idle"; }
  private fail(e: unknown) { this.stop(); this.cb.error(e); }

  // End the tap. Only the idle status line follows the download from here.
  private async watchPreparation(config: VoiceConfig, listen: boolean, speak: boolean) {
    this.stop(false);
    const gen = this.generation;
    let delay = 1000;
    while (gen === this.generation) {
      this.show("idle", waitingFor(config.server?.preparation) ?? "Voice is still getting ready.");
      await new Promise(resolve => setTimeout(resolve, delay));
      if (gen !== this.generation) return;
      const next = await api.getVoice().catch(() => undefined);
      if (gen !== this.generation) return;
      if (!next?.server || next.engine !== config.engine || next.language !== config.language) return this.stop(false);
      const server = next.server;
      if ((!listen || server.listen) && (!speak || server.speak)) return this.show("idle", tapAgain);
      if (!waitingFor(server.preparation) && server.state !== "installing" && server.preparation !== "queued" && server.preparation !== "getting_ready") {
        return this.show("idle", server.error || "Voice isn't ready. Check Settings → Web & voice.");
      }
      config = next;
      delay = Math.min(delay * 2, 30_000);
    }
  }

  async start(conversation: boolean, snapshot?: SessionState, prefix = "", suffix = "", tappedAt = Date.now(), useDevice = false) {
    const fresh = () => {
      const age = Date.now() - tappedAt;
      return age >= 0 && age < tapLifetime;
    };
    const canOpen = () => fresh() && this.cb.inFront();
    const expire = () => {
      if (!this.valid(gen)) return;
      this.stop(false);
      this.show("idle", tapAgain);
    };
    this.stop(false);
    this.inputAbort = new AbortController();
    const gen = ++this.generation;
    this.view = { ...idle(), phase: "starting", conversation, note: "Starting microphone…" }; this.cb.view(this.view);
    this.deviceListen = this.deviceSpeak = this.suppressed = false;
    this.prefix = prefix; this.suffix = suffix; this.confirmed = this.latest = "";
    this.seq = snapshot?.entries.at(-1)?.seq ?? 0;
    this.resetAnswer();
    this.stream = snapshot?.streaming ?? undefined;
    this.turnBusy = !!snapshot && !["idle", "error", "interrupted"].includes(snapshot.info.status);
    this.suppressed = this.turnBusy; this.cueGiven = false;
    try {
      const initial = await api.getVoice();
      if (!this.valid(gen)) return;
      this.cfg = initial;
      const engine = this.cfg.engine || (this.cfg.enabled ? "service" : "off");
      if (engine === "off") throw new Error("Voice is off. Turn it on in Settings → Web & voice.");
      if (engine === "openai" && !this.cfg.openai_key) throw new Error("Save your OpenAI API key in Passwords & keys before choosing OpenAI voice.");
      if (engine === "openrouter" && !this.cfg.openrouter_key) throw new Error("Save your OpenRouter API key in Passwords & keys before choosing OpenRouter voice.");
      const language = this.language();
      const local = engine === "auto" || engine === "device" || (engine === "service" && conversation) ? await support(language, this.inputAbort?.signal) : { listen: false, speak: false };
      if (!this.valid(gen)) return;
      // Automatic in the Android app: dictation goes to the server when it
      // can show live words and give its careful final hearing; a
      // conversation stays with the phone's recognizer (see listensOnDevice).
      if (useDevice && (engine !== "auto" || !local.listen)) throw new Error("Device speech isn't available.");
      this.deviceAvailable = engine === "auto" && local.listen && (useDevice || !this.cfg.server?.listen || this.missing !== this.recognizerKey());
      this.missing = undefined;
      this.deviceListen = listensOnDevice(engine, engine === "auto" ? this.deviceAvailable : local.listen, {
        android: android() && !useDevice, conversation, server: !!this.cfg.server?.listen && this.canStream(), connected: this.cb.online?.() ?? true,
      });
      // Android can listen locally while the app plays the reply. Prefer
      // that to native TTS (no gain or seek) when private speech is ready.
      const appVoice = engine === "auto" && conversation && android() && this.deviceListen && this.cfg.server?.speak;
      this.deviceSpeak = !appVoice && (engine === "auto" || engine === "device" || engine === "service") && deviceSpeaks(engine, local, serverMaySpeak(this.cfg.server));
      if (engine === "device" && (!this.deviceListen || (conversation && !this.deviceSpeak))) throw new Error("This device has no private speech engine for this language. Install an offline voice, or choose Automatic / On my server.");
      const serverListen = !this.deviceListen && ["auto", "server"].includes(engine);
      const serverSpeak = conversation && !this.deviceSpeak && ["auto", "server", "service"].includes(engine);
      if (this.cfg.server && (serverListen || serverSpeak)) {
        const ready = () => (!serverListen || !!this.cfg?.server?.listen) && (!serverSpeak || !!this.cfg?.server?.speak);
        let waited = false;
        // An older server still needs the first-use request. A new server is
        // already preparing on its own and never needs a tap to start it.
        if (!ready() && this.cfg.prepare_in_background === undefined && !this.cfg.server.preparation) {
          this.show("starting", "Getting voice ready…");
          waited = true;
          const config = await api.installVoice();
          if (!this.valid(gen)) return;
          this.cfg = config;
        }
        while (this.valid(gen)) {
          const config: VoiceConfig | undefined = this.cfg;
          const server = config?.server;
          const prep = server?.preparation;
          const active = prep === "queued" || prep === "getting_ready" || server?.state === "installing";
          if (ready() && (!active || !serverListen || config?.keep_audio || this.canStream())) {
            // Basic speech may already work when the last download stalls.
            // A fresh tap can use it, but never open it from a pending tap.
            if (waited && waitingFor(prep)) return expire();
            break;
          }
          if (prep === "off" || (!prep && config?.prepare_in_background === false)) throw new Error("Voice downloads are off. Use Check now in Settings → Web & voice.");
          if (!server || prep === "failed" || prep === "ready" || prep === "unsupported" || server.state === "unsupported" || (!prep && !active)) {
            throw new Error(server?.error || "Private speech isn't available on this server.");
          }
          if (config && (waitingFor(prep) || !canOpen())) {
            void this.watchPreparation(config, serverListen, serverSpeak);
            return;
          }
          waited = true;
          this.show("starting", "Getting voice ready…");
          await new Promise((resolve) => setTimeout(resolve, 1000));
          if (!this.valid(gen)) return;
          const next = await api.getVoice();
          if (!this.valid(gen)) return;
          if (next.engine !== config?.engine || next.language !== config?.language) throw new Error("Voice settings changed. Tap voice to start again.");
          this.cfg = next;
        }
      }
      if (!this.valid(gen)) return;
      // Check after the last await, including a slow settings reply or a suspended tab.
      if (!canOpen()) return expire();
      if (!conversation) {
        this.deadline = Date.now() + phraseLimitMs;
        this.dictationTimer = setTimeout(() => this.finishAtDeadline(gen), phraseLimitMs);
      }
      // Permission can itself take a long time. Abort releases a late grant.
      const opening = setTimeout(expire, tappedAt + tapLifetime - Date.now());
      const input = await this.openInput(gen).finally(() => clearTimeout(opening));
      if (!this.valid(gen) || (!input && !(conversation && this.board))) return;
      // The permission prompt can still own focus when the grant arrives.
      if (!fresh() || document.visibilityState !== "visible") return expire();
      this.output = playback(language, this.deviceSpeak, input?.recorder?.context, conversation);
      this.view.mic = !(conversation && this.board);
      if (!this.view.mic) this.releaseInput();
      this.show("listening");
      this.timer = setInterval(() => this.tick(gen), 40);
      if (this.finishing) { const send = this.sendAfter; this.finishing = false; this.finish(send); }
    } catch (e) { if (this.valid(gen)) this.fail(e); }
  }
  private deviceLevel(level: number) {
    const now = this.inputLevelAt = Date.now();
    this.inputLevel = level;
    if (!this.view.conversation || level <= .18) return;
    // Fresh meter events extend a word hold. Sound alone still needs
    // rising syllables, not a steady level, to keep the reply quiet.
    if (!this.soundHold && this.pausedAt !== undefined) this.heldWordsAt = now;
    // The phone may give no words until its final, long after playback.
    // Keep the sound it heard with this recognition until then.
    if (this.echoGuard(now)) {
      this.phrase.from ||= now - echoLag;
      this.phrase.over = true;
    } else if (now - (this.played.quietAt ?? 0) > echoRing) this.phrase.outside = now;
  }
  private async openInput(gen: number) {
    if (this.view.conversation && this.board) return;
    const signal = this.inputAbort?.signal;
    if (!signal || signal.aborted) return;
    const current = () => this.valid(gen) && !signal.aborted;
    // A failure reported while the microphone is still opening is decided
    // once the opening call returns: only then is there an input to replace.
    let opening = true, early: unknown;
    const failed = (e: Error) => {
      if (!current()) return;
      if (opening) early ??= e;
      else if (!this.serverInstead(gen, e)) this.fail(e);
    };
    const open = async () => {
      opening = true; early = undefined;
      const input = await listen(this.language(), this.deviceListen, (text, final, stable, confidence) => { if (current() && !(this.board && this.view.conversation)) this.words(text, final, gen, stable, confidence); }, failed, signal, level => { if (current()) this.deviceLevel(level); }, this.deadline ? { ms: Math.max(1, this.deadline - Date.now()), expired: () => { if (current()) this.stop(); } } : undefined);
      opening = false;
      if (early !== undefined) { input.cancel(); throw early; }
      return input;
    };
    try {
      let input: Input;
      try { input = await open(); }
      catch (e) {
        // The device's recognizer could not start: the server listens instead.
        if (!current() || !this.fallBack(e)) throw e;
        input = await open();
      }
      if (!current()) { input.cancel(); return; }
      this.input = input;
      if (this.view.conversation && input.recorder) {
        const rate = input.recorder.context?.sampleRate;
        input.recorder.reference = () => this.output?.reference?.(rate);
      }
      this.warmStream(gen);
      return input;
    } catch (e) { if (current()) throw e; }
  }
  /** Under Automatic a device recognizer that fails (it lacks the
   * language, or stopped) hands over to the server once, quietly, for the
   * rest of this session. A chosen "On this device" is never overridden,
   * and words already being finished are not heard twice. */
  private recognizerKey() { return `${android()}:${this.language()}:${this.cfg?.engine}:${this.canStream()}`; }
  private fallBack(e: unknown) {
    if (!this.deviceListen || this.cfg?.engine !== "auto" || !this.cfg.server?.listen || this.finalizing
        || (e as { name?: string })?.name === "AbortError") return false;
    this.deviceListen = false;
    this.deviceAvailable = false;
    if (lacksLanguage(e)) this.missing = this.recognizerKey();
    // What the device already heard of a dictation stays in front of the server's words.
    if (!this.view.conversation && this.latest) { this.prefix = compose(this.prefix, this.latest, ""); this.confirmed = this.latest = ""; }
    return true;
  }
  /** The device's recognizer stopped part-way: open the microphone again for the server. */
  private serverInstead(gen: number, e: unknown) {
    if (!this.fallBack(e)) return false;
    this.input?.cancel(); this.input = undefined;
    this.inputLevel = this.inputLevelAt = 0;
    void this.openInput(gen).then(input => { if (input && this.valid(gen)) this.show(this.view.phase === "starting" ? "starting" : this.readyPhase()); }, error => { if (this.valid(gen)) this.fail(error); });
    return true;
  }
  private board = false;
  boardOpen(open: boolean) {
    if (open === this.board) return;
    this.board = open;
    if (this.approval || this.view.muted || !this.view.conversation || this.view.phase === "starting") return;
    return this.setMuted(open);
  }
  async toggleMute() {
    if (this.board || this.approval || !this.fullView || !this.view.conversation || this.view.phase === "starting" || this.view.reopening) return;
    if (this.view.mic) this.recoverWords();
    return this.setMuted(!!this.view.mic);
  }
  private async setMuted(mute: boolean) {
    if (mute) {
      this.releaseInput();
      this.latest = ""; this.endpoint = false; this.finalizing = false;
      this.patch({ mic: false, muted: !this.board, reopening: false, live: undefined, level: this.audible ? this.view.level : 0 });
      this.show(this.readyPhase());
    } else {
      const gen = this.generation;
      this.inputAbort = new AbortController();
      this.patch({ reopening: true });
      try {
        if (!await this.openInput(gen) || !this.valid(gen)) return;
        this.patch({ mic: true, muted: false, reopening: false });
      } catch (e) { if (this.valid(gen)) this.fail(e); }
    }
  }
  private releaseInput() {
    this.live?.close(); this.ending?.close(); this.live = this.ending = undefined; this.streamFailed = false;
    this.speechJobs = []; this.speechRun = this.activeSpeech = undefined; this.clipJobs = 0; this.release();
    this.audioGeneration++;
    this.partialAbort?.abort(); this.partialAbort = undefined; this.partialBusy = false;
    this.inputAbort?.abort(); this.inputAbort = undefined;
    this.input?.cancel(); this.input = undefined;
    this.inputLevel = this.inputLevelAt = this.partialAt = this.frameLag = 0;
    this.pauses.reset(); this.clearWords();
  }
  private language() { const lang = this.cfg?.language; return lang ? (lang.includes("-") ? lang : lang === "en" ? "en-US" : lang) : navigator.language || "en-US"; }
  private composed(text: string) { return compose(this.prefix, text, this.suffix); }
  private draft(text: string) { this.cb.draft(this.composed(text)); }
  // A hold with nothing playing (the person talks while the agent works) has no echo.
  private echoGuard(at = Date.now()) { return this.audible || (this.pausedAt !== undefined && this.heldSound) || at < this.echoUntil; }
  /** The reply's words a recognizer may be reporting now: everything that
   * sounded since the phrase being heard began (its words can come from
   * no earlier sound), or within the time a recognizer lags behind the
   * sound when no phrase is open. Not a timer since the reply's last
   * sound: the wait between two pieces of a reply must not make its own
   * echo look like the person. A phrase that began after the reply went
   * quiet is the person's, whatever words it shares with the reply. */
  private replyHeard(now = Date.now()) {
    return this.played.since(this.phrase.from || now - echoLag);
  }
  private words(text: string, final: boolean, gen: number, stable = final ? text.length : 0, confidence?: number) {
    if (!this.valid(gen) || this.approval || text.length > 16_384) return;
    if (this.view.conversation) {
      const now = Date.now();
      if (text.trim()) this.phrase.from ||= now - (android() ? echoLag : browserLag);
      const said = this.replyHeard(now);
      this.phrase.over ||= this.echoGuard(now) || !!said;
      if (final) {
        const where = this.beside(now, true);
        const mine = !this.phrase.over ? text : confidence !== undefined && !(confidence >= .6) ? "" : where === "unmeasured"
          ? browserWords(text, said, this.latest, confidence) : confirmedWords(text, said, where);
        this.clearWords();
        if (/[\p{L}\p{N}]/u.test(mine)) this.enqueue(mine, handedOff => this.accept(mine, gen, handedOff));
        else this.release();
        return;
      }
      this.preview(text, stable, said);
    } else {
      const prefix = this.confirmed ? `${this.confirmed}${text ? " " : ""}` : "";
      this.liveWords(prefix + text, prefix.length + stable);
      if (final) { this.confirmed = this.latest; this.finishDevice(gen); }
    }
  }
  private preview(text: string, stable: number, said: string) {
    const where = this.beside(Date.now()), need = wordsNeeded(false);
    const mine = this.phrase.over || said ? personWords(text, said, need, where) : text;
    if (!mine) this.overlap.forget();
    else if (mine !== this.latest) this.overheard(mine, false, said, mine !== text || (where === "outside" && !!said), need);
    this.liveWords(mine, mine === text ? stable : 0);
  }
  /** Words heard while the reply plays or the agent works. Only confirmed
   * words hold the reply; nothing here ends the agent's turn. */
  private overheard(text: string, final = false, said?: string, careful = false, need = 4) {
    if (this.suppressed || this.approval || !(this.playing || this.turnBusy || this.pausedAt !== undefined)) return "none";
    const now = Date.now();
    const heard = this.overlap.hear(text, said ?? this.replyHeard(now), now, final, careful, need);
    if (heard === "talk") this.hold(now);
    if (heard !== "none" && heard !== "echo" && this.pausedAt !== undefined) this.heldWordsAt = now;
    return heard;
  }
  /** The person's words are about to be sent: end the reply and the turn. */
  private accept(text: string, gen: number, handedOff?: () => void) {
    if (!this.suppressed && (this.playing || this.turnBusy || this.pausedAt !== undefined)) { this.idlePauses = 0; this.barge(true); }
    handedOff?.();
    return this.send(text, gen);
  }
  /** Hold the reply while the person talks over it. Audio files pause; a
   * system voice can't pause cleanly, so its piece stops and is said again if
   * the words come to nothing. Nothing new starts while held. */
  private hold(now = Date.now()) {
    if (this.pausedAt) { this.pausedAt.phrase = this.phrase; return; }
    this.pausedAt = { time: now, phrase: this.phrase };
    this.heldWordsAt = now;
    this.heldSound = this.playing;
    if (this.audible && this.output?.duck(true)) this.audible = false;
    else if (this.activeLine) {
      // Only a line being heard has got anywhere; one not yet audible (again) starts over.
      this.heldLine = this.audible ? sayAgain(this.activeLine, now) : { ...this.activeLine, audibleAt: undefined };
      this.activeLine = undefined;
      this.outputGeneration++; this.outputAbort?.abort(); this.outputAbort = undefined;
      this.output?.cancel(); this.playing = false; this.audible = false;
    }
    if (this.heldSound) this.show("paused");
  }
  /** The words came to nothing: carry on with the reply, and ask for more
   * before holding it again. */
  private release(now = Date.now()) {
    if (this.pausedAt === undefined) return;
    const line = this.heldLine, sound = this.heldSound;
    if (this.soundHold) { this.idlePauses++; this.duck.rest(); }
    this.pausedAt = this.heldLine = undefined; this.heldSound = this.soundHold = false; this.heldWordsAt = 0;
    this.overlap.reset(sound);
    if (sound) this.echoUntil = now + 250;
    if (line) this.queue.unshift(line);
    else if (sound) this.output?.duck(false);
    if (this.view.phase === "paused") this.show("waiting");
    void this.drain();
  }
  private finishAtDeadline(gen: number) {
    if (!this.valid(gen) || !this.deadline || this.finalizing) return;
    // A timer is also armed before permission or a native grant can wait.
    if (!this.input?.recorder) this.stop();
    else this.finish();
  }
  private privateServer() { return this.cfg && ["auto", "server"].includes(this.cfg.engine) ? this.cfg.server : undefined; }
  private canStream() { return streamsWords(this.cfg, this.language()); }
  private warmStream(gen: number) {
    const recorder = this.input?.recorder;
    if (!recorder || this.live || this.ending || this.streamFailed || this.pauses.heard || !this.canStream()) return;
    // One short pre-open, with no PCM until a local frame crosses the gate.
    // Never keep an idle worker alive or refresh it repeatedly in silence.
    this.warmUntil = Date.now() + 3600;
    this.openStream(gen, recorder);
  }
  private openStream(gen: number, recorder: NonNullable<Input["recorder"]>, onset?: number) {
    const audioGen = this.audioGeneration;
    const current = () => this.valid(gen) && audioGen === this.audioGeneration && this.live === live;
    const live: LiveListen = this.live = new LiveListen(recorder, this.language(), e => {
      if (!current()) return;
      this.endpoint = !!e.endpoint;
      if (this.view.conversation) this.preview(e.text, e.stable, this.replyHeard());
      else this.liveWords(e.text, e.stable);
    }, () => {
      if (!current()) return;
      this.live = undefined;
      if (!live.started) return;
      this.streamFailed = true;
      if (!this.view.conversation && this.deviceAvailable) this.patch({ useDevice: this.offerDevice() });
      if (!this.audible && this.pausedAt === undefined) this.show(this.readyPhase(), afterPause);
    }, onset);
  }
  private offerDevice() {
    const gen = this.generation;
    return async () => {
      if (gen !== this.generation || !this.view.useDevice || !this.cb.inFront()) return;
      await this.start(false, undefined, compose(this.prefix, this.latest, ""), this.suffix, Date.now(), true);
    };
  }
  /** A stopped recorder cannot be reopened for the same words. Keep its
   * clip in this offer only, until dismissal, a new tap or a change of chat.
   * Retrying can only make a draft, even after a hold-to-send. */
  private recoverDictation(wav: { audio: string; mime: string }) {
    const draft = this.latest;
    if (draft) this.prefix = compose(this.prefix, draft, "");
    this.stop();
    const gen = this.generation;
    const retry = async () => {
      if (gen !== this.generation || !this.view.retry || !this.cb.inFront()) return;
      this.inputAbort = new AbortController();
      this.patch({ note: "Hearing your words…", retry: undefined, useDevice: undefined });
      try {
        const r = await api.transcribe(wav.audio, wav.mime, "server", false, this.inputAbort.signal, this.language(), this.cb.session?.());
        if (gen !== this.generation) return;
        if (!r.text.trim()) throw new Error("No words heard.");
        this.draft(r.text.trim()); this.stop();
      } catch { if (gen === this.generation) offer(); }
    };
    const offer = () => this.patch({ note: draft ? "Check the draft. Dictation stopped." : "Could not hear the recording.",
      retry: draft ? undefined : retry, useDevice: this.deviceAvailable ? this.offerDevice() : undefined });
    offer();
  }
  private frameLag = 0;
  private tick(gen: number) {
    if (!this.valid(gen)) return;
    const frames = this.input?.recorder?.frames?.();
    if (!frames) return this.observe(gen, Date.now(), 40);
    // A stalled recorder supplies no acoustic evidence, not even silence.
    // Advance from the last audio timestamp. The page clock can be seconds ahead.
    const now = Date.now();
    if (!frames.length) return this.holdDeadline(now - this.frameLag, 0);
    this.frameLag = now - frames[frames.length - 1].at;
    for (const frame of frames) {
      // Count only the interruption, never the earlier seconds of echo.
      if (frame.speech && (this.softened || this.phrase.extra)) this.phrase.speech += frame.ms;
      this.observe(gen, frame.at, frame.ms, frame.power, frame.speech);
    }
  }
  private holdDeadline(now: number, level: number) {
    if (!this.view.conversation || this.approval) return;
    // One new word that held long enough confirms the person is talking.
    if (this.pausedAt === undefined && this.overlap.due(now) && !this.suppressed && (this.playing || this.turnBusy)) this.hold(now);
    // Neither room noise nor a slow empty final can keep a reply on
    // hold. Don't let returning echo supply the missing evidence.
    if (this.soundHold && now - this.heldWordsAt >= pauseLongest
        && (this.heldWordsAt === this.pausedAt?.time || (!this.ending && !this.speechRun && level > .18))) {
      this.phrase.extra = this.phrase.speech = 0;
      this.release(now);
    } else if (this.pausedAt !== undefined && !this.speechRun && !this.ending
        && now - Math.max(this.heldWordsAt, this.pauses.lastVoice) >= holdQuiet) this.release(now);
  }
  private observe(gen: number, now: number, frame: number, power?: number, speech?: boolean) {
    const recorder = this.input?.recorder;
    const level = power !== undefined ? Math.min(1, power * 8) : recorder?.level() ?? (now - this.inputLevelAt < 180 ? this.inputLevel : 0), output = this.audible ? this.output?.level?.() ?? 0 : 0;
    if (this.deadline && now >= this.deadline && !this.finalizing) { this.finishAtDeadline(gen); return; }
    if (this.view.note.startsWith("Long phrase split") && now >= this.splitUntil) this.show(this.view.phase);
    const meter = this.view.phase === "speaking" ? output : this.view.phase === "waiting" || this.view.phase === "listening" ? level : 0;
    if (Math.round(meter * 48) !== Math.round(this.view.level * 48)) this.patch({ level: meter });
    if (this.view.conversation && !this.approval && (recorder || (this.deviceListen && android()))) {
      // Android gives us microphone levels, never samples. Native speech
      // has no output meter, so learn its echo against a constant reference
      // while audible. With no sustained rise there is no interruption.
      const reference = !recorder && this.deviceSpeak ? 1 : this.output?.power?.() ?? output / 3;
      const mic = power ?? recorder?.power?.() ?? level / 8;
      if (this.soundHold && this.duck.hearing(mic, frame, now)
          && (speech === undefined || speech && this.phrase.speech >= clearSpeech)) this.heldWordsAt = now;
      this.lowerReply(now, mic, this.audible ? reference : 0, frame);
    }
    this.holdDeadline(now, level);
    if (!recorder || this.finalizing || this.approval) return;
    const guarded = this.echoGuard(now);
    const english = /^en(?:-|$)/i.test(this.language());
    const vad = this.pauses.tick(level, now, guarded, this.latest, this.endpoint, output, english, frame);
    if (this.pauses.heard) {
      this.phrase.from ||= this.pauses.speechAt - 400;
      this.phrase.over ||= guarded;
      if (this.pauses.lastVoice === now && !guarded && !this.audible && now - (this.played.quietAt ?? 0) > echoRing) this.phrase.outside = now;
    }
    if (this.view.conversation) {
      // Sound alone never stops the reply: a loudspeaker's own echo, a cough
      // or the room can be as loud as a voice. Words decide (overheard).
      if (recorder.full) {
        this.splitUntil = now + 2500;
        this.show(this.view.phase);
        this.transcribe(gen);
        // The remainder of the frame belongs to the next phrase.
        const remainder = recorder.position - recorder.tailStart(120);
        if (remainder > 0 && level > .12) this.pauses.tick(level, now);
        return;
      }
      if (vad.finish && (!guarded || this.pauses.candidate || this.latest)) { this.transcribe(gen); return; }
    }
    const stream = this.canStream();
    if (this.live && !this.live.started && now >= this.warmUntil) {
      this.live.close(); this.live = undefined;
    }
    if (vad.discard) {
      // Give a live decoder time to confirm a very short word, but never
      // turn an undecoded cough over the answer into a destructive interrupt.
      if (this.live && now - this.pauses.lastVoice < 1000) { this.live.pump(); return; }
      if (this.view.conversation && this.pauses.candidate) { this.transcribe(gen); return; }
      this.release(now); this.pauses.reset(); this.live?.close(); this.live = undefined; this.streamFailed = false; this.clearWords();
      if (this.view.conversation) recorder.reset(380);
    }
    if (!this.pauses.heard && this.view.conversation) recorder.reset(380);
    if (stream && !this.streamFailed && !this.ending && this.pauses.heard) {
      if (this.live?.started) this.live.pump();
      else {
        // While a loudspeaker is playing, ordinary VAD finds the beginning
        // of the *reply*. Don't teach both decoders those seconds of echo.
        // Keep the lead-in of the sound that actually lowered the reply,
        // including consonants from before it cleared the acoustic gate.
        const over = this.phrase.over && !this.phrase.outside;
        if (over && !this.softened && !this.phrase.extra) return;
        const onset = recorder.tailStart(over ? 600 : now - this.pauses.speechAt + 120);
        if (this.live) this.live.begin(onset);
        else this.openStream(gen, recorder, onset);
      }
    }
    // Old servers may still advertise the earlier private clip previews.
    if (!stream && this.privateServer()?.live && !guarded && this.pauses.hasSpeech && now - this.pauses.speechAt > 2500 && !this.partialBusy && now - this.partialAt > 2500) {
      this.partialBusy = true; this.partialAt = now;
      const clip = recorder.snapshot(), audioGen = this.audioGeneration;
      const abort = this.partialAbort = new AbortController();
      void api.transcribe(clip.audio, clip.mime, "server", true, abort.signal, this.language()).then(r => {
        if (this.valid(gen) && audioGen === this.audioGeneration && !this.finalizing) this.liveWords(r.text);
      }).catch(() => {}).finally(() => { if (this.partialAbort === abort) { this.partialBusy = false; this.partialAbort = undefined; } });
    }
  }
  finish(send = false) {
    if (this.view.phase === "starting") { this.finishing = true; this.sendAfter = send; return; }
    if (this.view.phase === "idle" || this.finalizing || this.view.muted) return;
    this.sendAfter = send;
    if (this.input?.recorder) void this.transcribe(this.generation);
    else {
      this.finalizing = true;
      this.show("sending");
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
  private recoverWords() {
    const text = [this.activeSpeech?.words, ...this.speechJobs.map(job => job.words), this.latest].filter(Boolean).join(" ").trim();
    if (text) this.draft(text);
  }
  private enqueue(words: string, job: (handedOff: () => void) => Promise<void>) {
    if (this.approval) return;
    if (this.speechJobs.length >= 4) { this.fail(new Error("Voice could not keep up. Tap voice to start again.")); return; }
    this.speechJobs.push({ words, run: job });
    if (this.speechRun) return;
    const run = this.speechRun = {};
    void (async () => {
      try {
        while (this.speechRun === run && this.speechJobs.length) {
          const next = this.activeSpeech = this.speechJobs.shift()!;
          await next.run(() => { next.words = ""; });
        }
      } finally { if (this.speechRun === run) this.speechRun = this.activeSpeech = undefined; }
    })();
  }
  private transcribe(gen: number) {
    const recorder = this.input?.recorder;
    if (!recorder || this.finalizing || !this.valid(gen) || this.approval) return;
    this.partialAbort?.abort(); this.partialAbort = undefined; this.partialBusy = false;
    this.audioGeneration++;
    const conversation = this.view.conversation, signal = this.inputAbort?.signal;
    const current = () => this.valid(gen) && !signal?.aborted && !this.approval;
    if (conversation && this.clipJobs >= 2) {
      this.fail(new Error("Voice could not keep up. Tap voice to start again."));
      return;
    }
    // The whole of what the reply played while this phrase was heard, not
    // only how it opened: the reply's own words are never the next message.
    const echoAgainst = this.replyHeard();
    const guarded = conversation && (this.phrase.over || !!echoAgainst);
    const where = this.beside(Date.now(), true);
    // Even the final decoder can make two words of muffled speech
    // mixed with a loudspeaker. Ask for five frames of clearer sound.
    const clear = where !== "anywhere" || !recorder.frames || this.phrase.speech >= clearSpeech;
    const live = this.live?.started ? this.live : undefined;
    if (!live) this.live?.close();
    this.live = undefined; this.streamFailed = false;
    if (live) this.ending = live;
    const chat = this.cb.session?.();
    const streamed = live?.end({ session: chat }); // Copies the bounded tail before cut() swaps the buffer.
    const clip = conversation ? recorder.cut() : undefined;
    const words = this.latest, phrase = this.phrase;
    const rejected = () => {
      // Another phrase may already be holding the reply while this one finishes.
      if (this.pausedAt?.phrase === phrase) this.release();
      this.show(this.readyPhase());
    };
    this.pauses.reset();
    if (conversation) this.clearWords();
    else { this.finalizing = true; this.patch({ mic: false, useDevice: undefined }); }
    if (!this.audible) this.show("sending", "Hearing your words…");
    const job = async (handedOff?: () => void) => {
      let recording;
      try {
        recording = conversation ? undefined : await recorder.stop();
        let r = await streamed;
        if (this.ending === live) this.ending = undefined;
        if (!current()) return;
        if (!r) {
          const wav = recording ?? clip!();
          const engine = this.cfg?.engine;
          r = wav.ms >= 120 ? await api.transcribe(wav.audio, wav.mime, engine === "auto" ? "server" : engine || "service", false, signal, this.cfg?.language || navigator.language, chat) : { text: "", engine: "" };
        }
        if (!current()) return;
        this.finalizing = false;
        const text = r.text.trim();
        if (conversation) {
          // Live words can hold the reply, never end it. A fallback (or an
          // older server with no marker) is still only the live guess.
          const mine = !guarded ? text : clear && r.refined === true ? confirmedWords(text, echoAgainst, where) : "";
          if (/[\p{L}\p{N}]/u.test(mine)) await this.accept(mine, gen, handedOff);
          else rejected();
        } else {
          const send = this.sendAfter;
          if (text) this.draft(text);
          const full = this.composed(text);
          this.stop();
          if (send && text) await this.cb.send(full, false);
        }
      } catch (e) {
        if (!current()) return;
        if (guarded) rejected();
        else if (recording && this.privateServer()) this.recoverDictation(recording);
        else this.fail(e);
      }
      finally { if (conversation && current()) this.clipJobs--; }
    };
    if (conversation) { this.clipJobs++; this.enqueue(words, job); } else void job();
  }
  private async send(text: string, gen: number) {
    if (this.approval) return;
    if (this.fullView) this.patch({ heard: text, caption: undefined });
    this.show("sending");
    this.queue = []; this.suppressed = false; this.cueGiven = false; this.overlap.reset(); this.soundPaused = false;
    try {
      await this.cb.send(this.composed(text), true);
      if (this.valid(gen)) { this.prefix = this.suffix = ""; if (this.view.phase === "sending") this.show(this.readyPhase() === "listening" ? "waiting" : this.readyPhase()); }
    } catch (e) { if (this.valid(gen)) this.fail(e); }
  }
  interrupt() { if (!this.approval && (this.playing || this.turnBusy)) this.barge(); }
  private barge(keepSpeech = false) {
    this.suppressed = true;
    const wasBusy = this.turnBusy, talking = this.playing || this.audible;
    this.outputAbort?.abort(); this.outputAbort = undefined;
    this.prepared?.abort.abort(); this.prepared = undefined;
    this.audible = false; this.echoUntil = Date.now() + 250;
    clearTimeout(this.quietTimer); this.quietTimer = undefined;
    if (!keepSpeech) { this.pauses.reset(); this.input?.recorder?.reset(160); this.live?.close(); this.live = undefined; this.streamFailed = false; this.clearWords(); }
    this.outputGeneration++; this.output?.cancel(); this.queue = []; this.playing = false;
    this.pausedAt = this.heldLine = undefined; this.heldSound = this.soundHold = this.soundPaused = false; this.heldWordsAt = 0; this.overlap.reset();
    this.activeLine = undefined; this.step = undefined;
    if (this.view.caption) this.patch({ caption: undefined });
    this.resetAnswer();
    if (wasBusy) this.cb.interrupt(talking);
    this.turnBusy = false;
    this.show("listening");
  }
  private setApproval(pending: boolean) {
    if (this.approval === pending) return;
    this.approval = pending;
    const gen = this.generation;
    if (pending) {
      this.turnBusy = false;
      this.barge(); // Stop old speech, not the turn that owns the card.
      this.releaseInput(); this.patch({ mic: false, reopening: false });
      this.queue.push({ text: "Please respond in the chat.", step: newStep(), end: 0 });
      void this.drain();
    } else {
      this.suppressed = false;
      if (!this.view.muted && !this.board) {
        this.inputAbort = new AbortController();
        void this.openInput(gen).then(input => { if (input && this.valid(gen)) this.patch({ mic: true }); }).catch(e => { if (this.valid(gen) && !this.approval) this.fail(e); });
      }
      this.show(this.readyPhase());
    }
  }
  update(s?: SessionState) {
    if (!s || !this.view.conversation || this.view.phase === "idle" || this.view.phase === "starting") return;
    this.setApproval(!!s.approvals?.length);
    if (this.approval) { this.seq = s.entries.at(-1)?.seq ?? this.seq; this.stream = s.streaming ?? undefined; return; }
    this.turnBusy = !["idle", "error", "interrupted"].includes(s.info.status);
    const stream = s.streaming ?? undefined;
    if (this.suppressed) { this.stream = stream; this.seq = s.entries.at(-1)?.seq ?? this.seq; this.resetAnswer(); return; }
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
      if (startsTurn(entry)) { this.resetAnswer(entry.seq); this.soundPaused = false; this.reply = `${this.cb.session?.() ?? ""}:${entry.seq}`; }
      if (entry.kind !== "assistant") continue;
      // Native steps end their stream before committing the entry. Keep the
      // cursor across that gap, including when calls only appear at commit.
      const step = this.step ?? newStep();
      this.step = undefined;
      if (isProtocolEntry(entry) || entry.stop === "aborted" || entry.stop === "error") {
        this.mute(step);
        continue;
      }
      const text = wordsFrom(entry.content);
      this.said.set(entry.seq, step);
      if (hasCall(entry.content)) {
        const bookkeeping = entry.content.every(p => p.type !== "tool_call" || isAnswerBookkeeping(p.name));
        if (entry.content.some(p => p.type === "text" && trimAnswerText(p.text) && !isCheckAck(p.text) && (bookkeeping || !isWorkLeadIn(p.text)))) this.holdAnswer = true;
        this.mute(step);
      } else if (!this.holdAnswer) this.feed(step, text, true);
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
      else if (!stream.ended && !this.holdAnswer) this.feed(this.step, wordsFrom(stream.content), false);
    }
    if (!this.turnBusy && this.said.size) {
      let from = s.entries.length;
      while (from && s.entries[from - 1].seq > this.after) from--;
      if (s.info.status === "idle") {
        let heardThrough = this.after;
        for (const [seq, step] of this.said) if (step.heard) heardThrough = seq;
        const pending = new Map<number, string[]>();
        const sources = new Map(s.entries.slice(from).map(e => [e.seq, e]));
        for (const p of answerParts(s.entries.slice(from))) {
          const step = this.said.get(p.seq);
          // Already audible words cannot be moved. Never backfill behind them.
          if (p.seq < heardThrough || !step || (!step.muted && step.consumed)) continue;
          const entry = sources.get(p.seq);
          if (entry?.kind !== "assistant") continue;
          const prior = entry.content.slice(0, p.index).filter(part => part.type === "text").reduce((n, part) => n + part.text.length + 1, 0);
          const original = entry.content[p.index];
          const head = original?.type === "text" ? original.text.length - original.text.trimStart().length : 0;
          const parts = pending.get(p.seq) ?? [];
          parts.push(p.text.slice(Math.max(0, step.heard - prior - head)));
          pending.set(p.seq, parts);
        }
        for (const parts of pending.values()) this.feed(newStep(), parts.join("\n"), true);
      }
      this.resetAnswer();
    }
    void this.drain();
    this.prepare();
    if (!this.turnBusy && !this.playing && !this.queue.length && !this.finalizing && !this.speechRun) this.show("listening");
  }
  private feed(step: Step, text: string, final: boolean) {
    if (step.muted) return;
    const prefix = step.consumed.trimEnd();
    if (prefix && !text.startsWith(prefix)) return; // A rewritten step must not replay its lead-in.
    let used = text.startsWith(step.consumed) ? step.consumed.length : prefix.length;
    let part;
    while ((part = sentence(text.slice(used), final, used === 0 && !this.spokenWords && !this.playing && !this.queue.length))) {
      used += part.used;
      const words = spoken(part.text, this.language());
      if (!words) continue;
      // Join sentences into one utterance so the intonation flows. The first
      // line stays small for a quick start, and a line being synthesized is
      // never changed.
      const last = this.queue.at(-1), before = this.queue.at(-2) ?? this.activeLine;
      if (last && last.step === step && !last.started && this.prepared?.line !== last && (this.playing || last !== this.queue[0])
          && last.text.length + words.length < Math.min(lineLimit, Math.max(80, 2 * (before?.text.length ?? 0)))) {
        last.text += ` ${words}`; last.end = used;
      } else this.queue.push({ text: words, step, end: used });
    }
    step.consumed = text.slice(0, used);
  }
  private mute(step: Step) {
    if (step.muted) return;
    step.muted = true;
    this.queue = this.queue.filter(line => line.step !== step);
    if (this.heldLine?.step === step) this.heldLine = undefined;
    if (this.prepared?.line.step === step) {
      this.prepared.abort.abort(); this.prepared = undefined;
    }
    if (this.activeLine?.step === step && !this.activeLine.started) {
      // Invalidate even a synthesizer or player that completes after cancellation.
      this.outputGeneration++;
      this.outputAbort?.abort(); this.outputAbort = undefined;
      this.output?.cancel(); this.activeLine = undefined; this.playing = false;
    }
  }
  private prepare() {
    if (this.deviceSpeak || !this.activeLine || this.prepared || !this.queue.length) return;
    const abort = new AbortController(), line = this.queue[0];
    const work = speakLine(line.text, this.speechEngine(), this.reply || undefined, abort.signal);
    // A rejected lookahead is handled when consumed, not as an unhandled promise.
    void work.catch(() => {});
    this.prepared = { line, abort, work };
  }
  private speechEngine() { const e = this.cfg?.engine; return e === "auto" || e === "service" || !e ? "server" : e; }
  private async drain() {
    if (this.playing || !this.queue.length || !this.output || this.pausedAt !== undefined) return;
    this.playing = true;
    if (Date.now() >= this.echoUntil) this.spokenWords = "";
    const gen = this.generation, outGen = this.outputGeneration;
    try {
      while (this.queue.length && this.valid(gen) && outGen === this.outputGeneration) {
        // The person is talking: start nothing new until they finish.
        if (this.pausedAt !== undefined) { this.playing = false; return; }
        const line = this.activeLine = this.queue.shift()!;
        const { text } = line;
        this.show("waiting");
        // A line said again after a hold has no prepared audio of its own.
        const ready = this.prepared?.line === line ? this.prepared : undefined;
        if (ready) this.prepared = undefined;
        const abort = this.outputAbort = ready?.abort ?? new AbortController();
        const audio = this.deviceSpeak ? undefined : ready ? await ready.work : await speakLine(text, this.speechEngine(), this.reply || undefined, abort.signal);
        if (!this.valid(gen) || outGen !== this.outputGeneration) return;
        this.prepare();
        await this.output.play(text, audio, () => {
          if (!this.valid(gen) || outGen !== this.outputGeneration || this.audible) return;
          if (this.pausedAt !== undefined) return;
          line.audibleAt = Date.now();
          if (!line.started) {
            line.started = true;
            line.step.heard = Math.max(line.step.heard, line.end);
            this.spokenWords = this.spokenWords ? `${this.spokenWords} ${text}`.slice(-1200) : text;
          }
          if (!this.startedSpeech) { this.startedSpeech = true; if (!this.pauses.heard) this.input?.recorder?.reset(380); }
          this.played.start(text, line.audibleAt);
          this.audible = true;
          if (this.approval) this.show("approval");
          else if (this.fullView) this.patch({ phase: "speaking", note: "", level: 0, caption: text });
          else this.show("speaking");
        });
        if (!this.valid(gen) || outGen !== this.outputGeneration) return;
        this.activeLine = undefined; this.outputAbort = undefined; this.audible = false; this.echoUntil = Date.now() + 250;
        if (this.view.caption) this.patch({ caption: undefined });
        if (this.queue.length) this.show("waiting");
      }
      if (this.valid(gen) && outGen === this.outputGeneration) {
        this.playing = false; this.show(this.turnBusy ? "waiting" : "listening");
        this.echoUntil = Date.now() + 250;
        if (this.pausedAt === undefined) this.overlap.reset();
        this.startedSpeech = false;
        if (!this.pauses.heard) this.input?.recorder?.reset(380);
        this.warmStream(gen);
      }
    } catch (e) { if (this.valid(gen) && outGen === this.outputGeneration) this.fail(e); }
  }
  stop(preserve = true) {
    if (preserve && this.view.conversation) this.recoverWords();
    this.latest = ""; this.approval = false; this.deadline = this.splitUntil = 0;
    clearTimeout(this.dictationTimer); this.dictationTimer = undefined;
    this.generation++; this.outputGeneration++; clearInterval(this.timer); this.timer = undefined;
    // Drop a hold first: releasing it would carry on with the reply.
    this.pausedAt = this.heldLine = undefined; this.heldSound = this.soundHold = this.soundPaused = false; this.heldWordsAt = 0; this.overlap.reset();
    this.releaseInput();
    clearTimeout(this.finishTimer); this.finishTimer = undefined;
    clearTimeout(this.quietTimer); this.quietTimer = undefined; this.startedSpeech = false;
    this.outputAbort?.abort(); this.outputAbort = undefined;
    this.prepared?.abort.abort(); this.prepared = undefined;
    this.audible = false; this.echoUntil = 0;
    this.output?.dispose(); this.output = undefined;
    this.activeLine = this.step = this.stream = undefined;
    this.resetAnswer();
    this.queue = []; this.playing = this.finalizing = this.partialBusy = this.finishing = this.sendAfter = false;
    this.pauses.reset(); this.spokenWords = ""; this.played.clear(); this.duck.reset(); this.softened = false; this.partialAt = 0; this.view = idle(); this.cb.view(this.view);
  }
}
