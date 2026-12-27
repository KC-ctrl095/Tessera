// Loaded only when the user starts voice. WAV works with whisper.cpp without ffmpeg.
export interface Recording { audio: string; mime: string; ms: number }
export const phraseLimitMs = 120_000;
export interface AudioFrame { at: number; ms: number; power: number; speech: boolean }
export interface Recorder {
  frames?(): AudioFrame[];
  reference?: () => Float32Array | undefined;
  readonly full: boolean;
  readonly position: number;
  tailStart(ms: number): number;
  cut(): () => Recording;
  level(): number;
  /** The microphone's sound as measured (root mean square of the latest frame), not scaled or capped like `level`. */
  power?(): number;
  readonly context: AudioContext;
  pcm(from: number | undefined, chunkMs: number, flush: boolean, burst?: number): { audio: string; next: number } | undefined;
  snapshot(): Recording;
  reset(prerollMs?: number): void;
  stop(): Promise<Recording>;
  cue?(clearInput?: boolean): Promise<void>;
  cancel(): void;
}

export class VoiceError extends Error {
  constructor(public kind: "denied" | "missing" | "insecure" | "unsupported" | "failed", message: string) { super(message); }
}
export function voiceError(error: unknown): string {
  const name = (error as { name?: string })?.name;
  if (name === "NotAllowedError" || name === "PermissionDeniedError") return "Microphone permission was denied. Allow the microphone in your browser or system settings.";
  if (name === "NotFoundError" || name === "DevicesNotFoundError") return "No microphone was found. Connect one and try again.";
  if (name === "NotReadableError" || name === "TrackStartError") return "The microphone may be in use by another app. Close it and try again.";
  if (name === "SecurityError") return "Microphone access needs HTTPS or the Tessera app.";
  if (name === "NotSupportedError") return "This browser can't use the microphone. Try the Tessera app or another browser.";
  return error instanceof Error && error.message ? error.message : "Couldn't record on this device.";
}

export function voiceSupported(): boolean {
  return !!navigator.mediaDevices?.getUserMedia && !!(window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext);
}

export function wav(samples: Float32Array, rate: number): string {
  const count = Math.floor(samples.length * 16000 / rate);
  const bytes = new Uint8Array(44 + count * 2);
  const view = new DataView(bytes.buffer);
  const word = (at: number, text: string) => { for (let i = 0; i < text.length; i++) bytes[at + i] = text.charCodeAt(i); };
  word(0, "RIFF"); view.setUint32(4, bytes.length - 8, true); word(8, "WAVEfmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  word(36, "data"); view.setUint32(40, count * 2, true);
  writePcm(view, 44, samples, rate, count);
  return base64(bytes);
}

function writePcm(view: DataView, offset: number, samples: Float32Array, rate: number, count: number) {
  for (let i = 0; i < count; i++) {
    const from = Math.floor(i * rate / 16000), to = Math.max(from + 1, Math.floor((i + 1) * rate / 16000));
    let sum = 0;
    for (let j = from; j < to && j < samples.length; j++) sum += samples[j];
    const value = Math.max(-1, Math.min(1, sum / (to - from)));
    view.setInt16(offset + i * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true);
  }
}

function base64(bytes: Uint8Array) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

export function checkAbort(signal?: AbortSignal) { if (signal?.aborted) throw new DOMException("Voice canceled", "AbortError"); }
export function cancellable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  checkAbort(signal);
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(new DOMException("Voice canceled", "AbortError")); };
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** Residual speaker echo can change the first syllable even with the browser's
 * canceller on. Find a delayed copy, then subtract only its projection. Never
 * use this to decide if the person is talking. The meter gets the raw input. */
export function removeEcho(mic: Float32Array, speaker: Float32Array) {
  const n = mic.length;
  let best = 0, offset = -1;
  // Search on a sparse grid of samples. Verify the match on the full 40 ms
  // before touching the sound. The input and output needn't share a clock.
  const step = Math.max(1, Math.floor(n / 64));
  for (let start = 0; start <= speaker.length - n; start++) {
    let cross = 0, power = 0;
    for (let i = 0; i < n; i += step) {
      const s = speaker[start + i];
      cross += s * mic[i]; power += s * s;
    }
    if (power > .001 && cross * cross > best * power) { best = cross * cross / power; offset = start; }
  }
  if (offset < 0) return;
  let cross = 0, power = 0, total = 0;
  for (let i = 0; i < n; i++) {
    const s = speaker[offset + i];
    cross += s * mic[i]; power += s * s; total += mic[i] * mic[i];
  }
  if (cross * cross < .3 * power * total || Math.abs(cross) > power) return;
  const gain = cross / power;
  for (let i = 0; i < n; i++) mic[i] = Math.max(-1, Math.min(1, mic[i] - gain * speaker[offset + i]));
}

export async function startRecording(signal?: AbortSignal, failed?: (e: Error) => void): Promise<Recorder> {
  checkAbort(signal);
  if (!voiceSupported()) throw new VoiceError("unsupported", window.isSecureContext ? "This browser can't use the microphone. Try the Tessera app or another browser." : "Voice needs HTTPS or the Tessera app.");
  let stream: MediaStream | undefined;
  let ctx: AudioContext | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let node: ScriptProcessorNode | AudioWorkletNode | undefined;
  let mute: GainNode | undefined;
  const frames: AudioFrame[] = [];
  let reference: Recorder["reference"];
  let origin: number | undefined;
  let chunks: Float32Array[] = [], rest: Float32Array[] = [], length = 0, restLength = 0, captured = 0, rms = 0, lastFrame = 0, done = false;
  const ended = () => { release(); failed?.(new Error("The microphone disconnected. Tap voice to start again.")); };
  const release = () => {
    if (done) return;
    done = true;
    signal?.removeEventListener("abort", release);
    if (node && "port" in node) node.port.close();
    else if (node) node.onaudioprocess = null;
    source?.disconnect(); node?.disconnect(); mute?.disconnect();
    stream?.getTracks().forEach((t) => { t.removeEventListener("ended", ended); t.stop(); });
    void ctx?.close().catch(() => {});
    chunks = []; rest = []; length = restLength = 0;
  };
  signal?.addEventListener("abort", release, { once: true });
  try {
    const opened = await cancellable(navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } }).then(s => {
      // Permission prompts cannot be aborted; a late grant must never stay open.
      stream = s;
      if (signal?.aborted) { s.getTracks().forEach(t => t.stop()); checkAbort(signal); }
      return s;
    }), signal);
    checkAbort(signal);
    opened.getAudioTracks().forEach(track => track.addEventListener("ended", ended, { once: true }));
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    ctx = new AC();
    source = ctx.createMediaStreamSource(opened);
    const capture = (input: Float32Array, time: number) => {
      if (done) return;
      let sum = 0;
      for (const value of input) sum += value * value;
      rms = Math.sqrt(sum / input.length);
      lastFrame = performance.now();
      // The audio clock keeps running when the page stalls. A delayed batch
      // of callbacks must not turn one look at the meter into many frames.
      const ms = input.length * 1000 / ctx!.sampleRate;
      const audio = time * 1000;
      origin ??= Date.now() - audio;
      // A muffled voice can rise and fall just like speech, but lacks
      // the faster changes of clear words. Compare samples 1/16 ms apart.
      const lag = Math.max(1, Math.round(ctx!.sampleRate / 16000));
      let change = 0;
      if (rms > .02) for (let i = lag; i < input.length; i++) change += (input[i] - input[i - lag]) ** 2;
      frames.push({ at: origin + audio, ms, power: rms, speech: change > .16 ** 2 * sum });
      if (frames.length > 32) frames.shift();
      const speaker = rms > .005 && reference?.();
      if (speaker) removeEcho(input, speaker);
      const room = ctx!.sampleRate * phraseLimitMs / 1000 - length;
      const take = Math.min(room, input.length);
      if (take) { chunks.push(input.slice(0, take)); length += take; captured += take; }
      if (take < input.length && restLength < ctx!.sampleRate) {
        rest.push(input.slice(take)); restLength += input.length - take;
      }
    };
    // Prefer the audio thread. ScriptProcessor loses blocks when the page
    // is busy (often the very first word of an interruption).
    if (ctx.audioWorklet) {
      try {
        await cancellable(ctx.audioWorklet.addModule(new URL("./voice/frames.js?no-inline", import.meta.url)), signal);
        checkAbort(signal);
        node = new AudioWorkletNode(ctx, "microphone-frames", { channelCount: 1, channelCountMode: "explicit" });
        node.port.onmessage = ({ data }) => capture(data.samples, data.time);
      } catch { checkAbort(signal); }
    }
    if (!node) {
      node = ctx.createScriptProcessor(2048, 1, 1);
      node.onaudioprocess = e => capture(e.inputBuffer.getChannelData(0), e.playbackTime);
    }
    mute = ctx.createGain(); mute.gain.value = 0;
    source.connect(node); node.connect(mute); mute.connect(ctx.destination);
    await cancellable(ctx.resume(), signal);
    checkAbort(signal);
  } catch (e) {
    release();
    if ((e as DOMException)?.name === "AbortError") throw e;
    const denied = (e as DOMException)?.name === "NotAllowedError";
    throw new VoiceError(denied ? "denied" : (e as DOMException)?.name === "NotFoundError" ? "missing" : "failed", voiceError(e));
  }
  const rate = ctx!.sampleRate;
  const record = (parts: Float32Array[], size: number) => {
    const samples = new Float32Array(size); let at = 0;
    for (const part of parts) { samples.set(part, at); at += part.length; }
    return { audio: wav(samples, rate), mime: "audio/wav", ms: Math.round(size / rate * 1000) };
  };
  const snapshot = () => record(chunks, length);
  return {
    get full() { return length >= rate * phraseLimitMs / 1000; },
    get position() { return captured; },
    tailStart(ms) { return captured - Math.min(length, Math.ceil(rate * ms / 1000)); },
    cut() {
      const parts = chunks, size = length;
      chunks = rest; length = restLength; rest = []; restLength = 0; captured += length;
      return () => record(parts, size);
    },
    context: ctx!,
    set reference(read: Recorder["reference"]) { reference = read; },
    frames: () => frames.splice(0),
    level: () => performance.now() - lastFrame < 140 ? Math.min(1, rms * 8) : 0,
    power: () => performance.now() - lastFrame < 140 ? rms : 0,
    pcm(from, chunkMs, flush, burst = 3) {
      const rate = ctx!.sampleRate, start = captured - length;
      const cursor = from ?? start;
      if (cursor < start || captured - cursor > rate * 1.25) throw new Error("Live speech fell behind");
      const frame = Math.round(rate * chunkMs / 1000);
      const available = captured - cursor;
      // Catch up after a slow round trip without ever exceeding 400 ms.
      const take = flush ? Math.min(available, frame * 3) : Math.min(burst, Math.floor(available / frame)) * frame;
      const count = Math.floor(take * 16000 / rate);
      if (!count) return;
      const pcm = new Float32Array(take);
      let offset = cursor - start, written = 0;
      for (const c of chunks) {
        if (offset >= c.length) { offset -= c.length; continue; }
        const part = c.subarray(offset, offset + take - written);
        pcm.set(part, written); written += part.length; offset = 0;
        if (written === take) break;
      }
      const bytes = new Uint8Array(count * 2);
      writePcm(new DataView(bytes.buffer), 0, pcm, rate, count);
      return { audio: base64(bytes), next: cursor + take };
    },
    async cue(clearInput = true) {
      if (done || !ctx) return;
      // A quiet local tone, never a cloud request. Capture is cleared below
      // before listening begins, so the cue cannot become its own utterance.
      const tone = ctx.createOscillator(), gain = ctx.createGain();
      tone.frequency.value = 660;
      gain.gain.setValueAtTime(.035, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(.001, ctx.currentTime + .07);
      tone.connect(gain); gain.connect(ctx.destination);
      tone.start(); tone.stop(ctx.currentTime + .075);
      // Include a short room-echo tail before clearing capture and showing ready.
      await new Promise<void>((resolve) => setTimeout(resolve, 150));
      tone.disconnect(); gain.disconnect();
      if (!done && clearInput) { chunks = []; length = rms = 0; }
    },
    snapshot,
    reset(prerollMs = 0) {
      const keep = Math.min(length, Math.round(ctx!.sampleRate * prerollMs / 1000));
      if (keep !== length) {
        const tail: Float32Array[] = [];
        for (let i = chunks.length - 1, left = keep; i >= 0 && left > 0; i--) {
          const c = chunks[i]; tail.push(c.subarray(Math.max(0, c.length - left))); left -= c.length;
        }
        chunks = tail.reverse(); length = keep;
      }
    },
    async stop() {
      if (done) throw new Error("Recording already finished");
      if (!length) { release(); throw new Error("No speech was recorded. Try again."); }
      const result = snapshot(); release(); return result;
    },
    cancel: release,
  };
}
