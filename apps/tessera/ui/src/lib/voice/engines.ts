import { isTauri } from "../util";
import { checkAbort, cancellable, startRecording, type Recorder } from "../voice";
import { duckLevel, pickVoice, voiceQuality } from "./flow";
import { fadeOut, Player, type Whole } from "./streamed";
import { Speech, webOutput } from "./speech";

interface RecognitionResult { isFinal: boolean; [index: number]: { transcript: string; confidence?: number } }
interface Recognition {
  processLocally: boolean; lang: string; interimResults: boolean; continuous: boolean;
  onresult: ((e: { results: ArrayLike<RecognitionResult> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null; onend: (() => void) | null;
  start(): void; stop(): void; abort(): void;
}
interface RecognitionClass {
  new(): Recognition;
  available?: (options: { langs: string[]; processLocally: boolean }) => Promise<string>;
}
export interface Input { finish(): void; cancel(): void; recorder?: Recorder }
/** The Android app (not a browser on an Android phone). */
export const android = () => isTauri && /Android/i.test(navigator.userAgent);
const recognizer = () => (window as unknown as { SpeechRecognition?: RecognitionClass; webkitSpeechRecognition?: RecognitionClass }).SpeechRecognition ?? (window as unknown as { webkitSpeechRecognition?: RecognitionClass }).webkitSpeechRecognition;
async function native<T>(command: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
  checkAbort(signal);
  const { invoke } = await import("@tauri-apps/api/core");
  checkAbort(signal); // no await between admission and invoke
  const result = await cancellable(invoke<T>(command, args), signal);
  checkAbort(signal);
  return result;
}
/** `speak`: an offline voice exists. `natural`: it is clearly not robotic.
 * `voice`: the one that would be used, for Settings to show. */
export interface Support { listen: boolean; speak: boolean; natural?: boolean; voice?: string }
export async function support(language: string, signal?: AbortSignal): Promise<Support> {
  checkAbort(signal);
  if (android()) {
    let s = await native<{ listen: boolean; speak: boolean; initializing?: boolean; voice?: string; engine?: string }>("voice_status", { language }, signal);
    for (let i = 0; i < 5 && s.initializing; i++) {
      await new Promise((r) => setTimeout(r, 300));
      s = await native("voice_status", { language }, signal);
    }
    // Android's own engines are natural; only a robotic engine (Pico, eSpeak) is not.
    return { listen: s.listen, speak: s.speak, natural: s.speak && voiceQuality({ name: `${s.engine ?? ""} ${s.voice ?? ""}` }) > 0, voice: s.voice };
  }
  const R = recognizer();
  let listen = false;
  // Older Web Speech APIs use their maker's cloud. Never start those.
  if (R?.available) {
    try { listen = await R.available({ langs: [language], processLocally: true }) === "available"; } catch { /* server fallback */ }
  }
  if (typeof speechSynthesis !== "undefined" && !speechSynthesis.getVoices().length) {
    await new Promise<void>((resolve) => { const timer = setTimeout(done, 500); function done() { clearTimeout(timer); speechSynthesis.removeEventListener("voiceschanged", done); resolve(); } speechSynthesis.addEventListener("voiceschanged", done); });
  }
  checkAbort(signal);
  const voice = typeof speechSynthesis !== "undefined" ? pickVoice(speechSynthesis.getVoices(), language) : undefined;
  return { listen, speak: !!voice, natural: !!voice && voiceQuality(voice) === 2, voice: voice?.name };
}

let listenGeneration = 0;
export async function listen(language: string, device: boolean, words: (text: string, final: boolean, stable?: number, confidence?: number) => void, failed: (e: Error) => void, signal?: AbortSignal, level?: (value: number) => void, deadline?: { ms: number; expired: () => void }): Promise<Input> {
  checkAbort(signal);
  if (!device) { const recorder = await startRecording(signal, failed); checkAbort(signal); return { recorder, finish() {}, cancel: () => recorder.cancel() }; }
  if (android()) {
    const gen = ++listenGeneration, operation = crypto.randomUUID();
    const { Channel, invoke } = await import("@tauri-apps/api/core");
    checkAbort(signal);
    if (gen !== listenGeneration) throw new DOMException("Voice replaced", "AbortError");
    const events = new Channel<{ text?: string; final?: boolean; confidence?: number; error?: string; level?: number; expired?: boolean }>();
    events.onmessage = (e) => {
      if (e.expired) deadline?.expired();
      else if (e.error) failed(new Error(e.error));
      else if (typeof e.text === "string") words(e.text, !!e.final, undefined, e.confidence);
      else if (typeof e.level === "number" && Number.isFinite(e.level)) level?.(Math.max(0, Math.min(1, e.level)));
    };
    const cancel = () => { events.onmessage = () => {}; if (gen === listenGeneration) { listenGeneration++; void invoke("voice_cancel", { operation }).catch(() => {}); } };
    signal?.addEventListener("abort", cancel, { once: true });
    try { checkAbort(signal); await cancellable(invoke("voice_listen", { language, events, operation, deadlineMs: deadline?.ms }), signal); checkAbort(signal); }
    catch (e) { signal?.removeEventListener("abort", cancel); cancel(); throw e; }
    return { finish: () => { if (!signal?.aborted && gen === listenGeneration) void invoke("voice_finish", { operation }).catch(failed); }, cancel: () => { signal?.removeEventListener("abort", cancel); cancel(); } };
  }
  const R = recognizer();
  if (!R?.available) throw new Error("Private speech recognition isn't available on this device. Choose Automatic or On my server.");
  const r = new R();
  r.processLocally = true; r.lang = language; r.interimResults = true; r.continuous = false;
  r.onresult = (e) => {
    let text = "", stable = 0, final = true;
    let confidence: number | undefined;
    for (let i = 0; i < e.results.length; i++) {
      const best = e.results[i][0];
      text += best.transcript;
      if (best.confidence !== undefined) confidence = Math.min(confidence ?? 1, best.confidence);
      final &&= e.results[i].isFinal;
      if (final) stable = text.trimStart().length;
    }
    words(text.trim(), final, Math.min(stable, text.trim().length), confidence);
  };
  let active = true;
  r.onerror = (e) => { if (e.error !== "no-speech" && e.error !== "aborted") { active = false; failed(new Error(`Speech recognition stopped (${e.error}). Try On my server.`)); } };
  r.onend = () => { if (active) { try { r.start(); } catch { active = false; failed(new Error("Could not restart the microphone.")); } } };
  checkAbort(signal);
  const cancel = () => { active = false; r.onresult = null; r.onerror = null; r.onend = null; r.abort(); };
  signal?.addEventListener("abort", cancel, { once: true });
  try { r.start(); } catch (e) { signal?.removeEventListener("abort", cancel); cancel(); throw e; }
  return { finish() { active = false; r.stop(); }, cancel() { signal?.removeEventListener("abort", cancel); cancel(); } };
}

export interface Playback {
  /** `audio`: a whole sentence, or one still arriving in pieces (`Speech`). */
  play(text: string, audio?: Whole | Speech, started?: () => void): Promise<void>;
  /** Hold the sound where it pauses cleanly (audio files). System voices
   * stutter or restart when paused, so they return false and keep going. */
  duck(value: boolean): boolean;
  /** Lower the sound to about a third within about 150 ms, or bring it
   * back as smoothly. It goes on playing: this is never a pause. */
  soften(value: boolean): void;
  cancel(): void;
  dispose(): void;
  level(): number;
  /** The sound as it is played now, measured over the last 40 ms or so
   * (root mean square, 0 to 1): what a microphone nearby may be hearing. */
  power?(): number;
  reference?(rate: number): Float32Array | undefined;
}
export function playback(language: string, device: boolean, context?: AudioContext, independent = false): Playback {
  // A conversation can release capture while its current audio is still playing.
  let owned: AudioContext | undefined;
  if (independent && !device) {
    try {
      const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      context = owned = new AC();
      void owned.resume().catch(() => {});
    } catch { context = undefined; }
  }
  let cancel: (() => void) | undefined;
  let meter: AnalyserNode | undefined;
  let attenuate: ((value: boolean) => void) | undefined;
  // Whether the sound is lowered, and how to lower what plays now.
  let soft = false;
  let volume: ((value: boolean) => void) | undefined;
  const wide = new Float32Array(16384);
  return {
    reference(rate) {
      if (!meter || meter.context.sampleRate !== rate) return;
      meter.getFloatTimeDomainData(wide);
      return wide;
    },
    power() {
      if (!meter) return 0;
      meter.getFloatTimeDomainData(wide);
      let sum = 0;
      for (let i = wide.length - 2048; i < wide.length; i++) sum += wide[i] ** 2;
      return Math.sqrt(sum / 2048);
    },
    duck(value) { if (!attenuate) return false; attenuate(value); return true; },
    soften(value) { if (value === soft) return; soft = value; volume?.(value); },
    level() {
      if (!meter) return 0;
      meter.getFloatTimeDomainData(wide);
      let sum = 0;
      for (let i = wide.length - 256; i < wide.length; i++) sum += wide[i] ** 2;
      return Math.min(1, Math.sqrt(sum / 256) * 3);
    },
    async play(text, audio, started) {
      let stop: ((error?: Error) => void) | undefined;
      // A stalled player ends the call. Time held while the person talks over
      // the piece doesn't count: they may talk for a while.
      let left = Math.min(90_000, Math.max(15_000, text.length * 150 + 8000)), since = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const run = () => {
        if (timer !== undefined) return;
        since = Date.now();
        timer = setTimeout(() => stop?.(new Error("Speech playback stopped responding. Tap voice to try again.")), left);
      };
      // This clock belongs to the line, even while a broken stream is
      // being replaced. Only a hold stops it during playback.
      const held = () => timer === undefined;
      const hold = () => {
        if (timer === undefined) return;
        clearTimeout(timer); timer = undefined;
        left = Math.max(0, left - (Date.now() - since));
      };
      run();
      try {
        if (device && android()) {
          const abort = new AbortController(), operation = crypto.randomUUID();
          cancel = stop = () => abort.abort();
          const { Channel, invoke } = await import("@tauri-apps/api/core");
          checkAbort(abort.signal);
          cancel = stop = () => { abort.abort(); void invoke("voice_quiet", { operation }).catch(() => {}); };
          const events = new Channel<{ started?: boolean }>();
          events.onmessage = e => { if (e.started && !abort.signal.aborted) started?.(); };
          const speaking = invoke("voice_say", { language, text, operation, events });
          await cancellable(speaking, abort.signal);
          checkAbort(abort.signal);
          return;
        }
        return await new Promise<void>((resolve, reject) => {
          let ended = false;
          const finish = (error?: Error) => { if (ended) return; ended = true; cancel = undefined; attenuate = undefined; error ? reject(error) : resolve(); };
          if (device) {
            const voice = pickVoice(speechSynthesis.getVoices(), language);
            if (!voice) return finish(new Error("No offline voice for this language is installed. Choose Automatic or On my server."));
            const utterance = new SpeechSynthesisUtterance(text); utterance.voice = voice; utterance.lang = language;
            // Never pause a system voice: on Linux pause and resume stutter.
            utterance.onstart = () => started?.();
            utterance.onend = () => finish();
            utterance.onerror = () => finish(new Error("Could not speak on this device."));
            cancel = stop = (error?: Error) => {
              utterance.onstart = utterance.onend = utterance.onerror = null;
              speechSynthesis.cancel(); finish(error);
            };
            speechSynthesis.speak(utterance);
          } else {
            if (!audio) return finish(new Error("No audio came from the server."));
            if (audio instanceof Speech && !audio.whole) return pieces(audio);
            file(audio instanceof Speech ? audio.whole! : audio);
          }
          // A sentence still arriving: play its pieces back to back.
          function pieces(speech: Speech) {
            const sound = context;
            // No sound graph to schedule on: one file, once it is complete.
            if (sound?.state !== "running") {
              cancel = stop = (error?: Error) => finish(error);
              void speech.wav().then(whole => { if (!ended) file(whole); }, e => finish(e?.name === "AbortError" ? undefined : e));
              return;
            }
            let own: AnalyserNode | undefined;
            const output = webOutput(sound, node => { if (node) meter = own = node; else if (meter === own) meter = undefined; });
            const lower = volume = (value: boolean) => output.soften(value);
            if (soft) output.soften(true);
            const timer = setInterval(() => player.tick(), 40);
            const close = () => { clearInterval(timer); player.stop(); output.close(); if (volume === lower) volume = undefined; };
            // A test rig can follow this player as it follows an audio element.
            const note = (kind: "playing" | "stop" | "ended") => (globalThis as { __speechMark?: (kind: string, player: object, at: number, seconds: number) => void }).__speechMark?.(kind, player, player.played(), speech.pieces.seconds);
            let sounds = false;
            const player = new Player(speech.pieces, output, {
              started: () => { sounds = true; note("playing"); started?.(); },
              done: error => {
                if (!error) note("ended");
                sounds = false;
                close();
                if (!error || (error as { name?: string }).name === "AbortError") return finish();
                if (ended) return;
                // The stream broke part-way: the sentence again, whole.
                const from = held() ? player.played() : 0;
                attenuate = value => value ? hold() : run();
                cancel = stop = (e?: Error) => finish(e);
                speech.again().then(whole => { if (!ended) file(whole, from); }, () => finish(error instanceof Error ? error : new Error("Could not play speech. Tap voice again to retry.")));
              },
            });
            (globalThis as { __speechPlayers?: Player[] }).__speechPlayers?.push(player);
            cancel = stop = (error?: Error) => { if (sounds) note("stop"); sounds = false; close(); finish(error); };
            attenuate = value => { if (value) { if (sounds) note("stop"); sounds = false; hold(); player.hold(true); } else { run(); player.hold(false); } };
            player.tick();
          }
          function file(audio: Whole, from = 0) {
            // Only audio, and no more than the server's own 16 MiB limit (base64: 4/3).
            if (!/^audio\/[a-z0-9.+-]+$/i.test(audio.mime) || audio.audio.length > 22_400_000) return finish(new Error("The server sent something that isn't speech."));
            const bytes = Uint8Array.from(atob(audio.audio), (c) => c.charCodeAt(0));
            const url = URL.createObjectURL(new Blob([bytes], { type: audio.mime }));
            const player = new Audio(url);
            let source: MediaElementAudioSourceNode | undefined;
            let analyser: AnalyserNode | undefined;
            let level: GainNode | undefined;
            // Use the already running capture graph; offline system voices
            // don't expose their audio, and keep the still speaking mark.
            if (context?.state === "running" && player instanceof HTMLMediaElement && context.createMediaElementSource) {
              try {
                analyser = context.createAnalyser(); analyser.fftSize = wide.length;
                source = context.createMediaElementSource(player);
                // The meter reads the sound as it is played, lowered or not.
                level = context.createGain();
                level.gain.value = soft ? duckLevel : 1;
                source.connect(level); level.connect(analyser); analyser.connect(context.destination);
                meter = analyser;
              } catch { level = undefined; if (source) { source.disconnect(); source.connect(context.destination); } }
            }
            const mine = (value: boolean) => {
              const target = value ? duckLevel : 1;
              if (level) level.gain.setTargetAtTime(target, level.context.currentTime, value ? .018 : .05);
              else player.volume = target;
            };
            player.onplaying = () => started?.();
            let fadeTimer: ReturnType<typeof setTimeout> | undefined;
            const cleanup = () => {
              clearTimeout(fadeTimer);
              if (volume === mine) volume = undefined;
              if (meter === analyser) meter = undefined;
              source?.disconnect(); analyser?.disconnect();
              player.onplaying = null; player.pause(); player.removeAttribute("src"); player.load(); URL.revokeObjectURL(url);
            };
            player.onended = () => { cleanup(); finish(); };
            player.onerror = () => { cleanup(); finish(new Error("Could not play speech. Tap voice again to retry.")); };
            cancel = stop = (error?: Error) => { player.onended = player.onerror = null; cleanup(); finish(error); };
            let attempt = 0;
            attenuate = value => {
              clearTimeout(fadeTimer);
              const current = ++attempt;
              if (value) {
                hold(); volume = undefined;
                from = player.currentTime;
                if (!level) return player.pause();
                level.gain.setTargetAtTime(0, level.context.currentTime, fadeOut / 5);
                fadeTimer = setTimeout(() => player.pause(), fadeOut * 1000);
                return;
              }
              if (current > 1 || from) player.currentTime = from;
              volume = mine; mine(soft);
              run();
              void player.play().catch(() => {
                if (ended || current !== attempt) return;
                cleanup(); finish(new Error("Audio playback was blocked. Tap voice again to retry."));
              });
            };
            if (!held()) attenuate(false);
          }
        });
      } finally { hold(); if (cancel === stop) cancel = undefined; }
    },
    cancel() { cancel?.(); cancel = undefined; },
    dispose() { cancel?.(); cancel = undefined; void owned?.close().catch(() => {}); owned = undefined; },
  };
}
