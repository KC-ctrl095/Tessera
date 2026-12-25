// One sentence asked of the server's voice, streamed where the server does
// that: its pieces arrive as `speech_piece` events while the voice is still
// making it, and the reply to `speak` ends them. A server that doesn't
// stream (an older one, or a cloud voice) simply replies with the whole
// sentence, and that is played as before.
import { backend } from "../backend";
import { connectionGeneration } from "../connectionGeneration";
import type { Request } from "../../proto/Request";
import type { SpeechAudio } from "../../proto/SpeechAudio";
import { duckLevel } from "./flow";
import { fadeOut, lead, Pieces, type Output, type Piece, type Whole } from "./streamed";

const canceled = () => new DOMException("Voice canceled", "AbortError");

export class Speech {
  readonly pieces = new Pieces();
  /** The server answered with the whole sentence instead of pieces. */
  whole?: Whole;
  /** Settles when there is something to play: the first piece, or the whole sentence. */
  readonly ready: Promise<Speech>;
  constructor(readonly text: string, private engine: string | undefined, private signal: AbortSignal | undefined, private answer?: string) {
    this.ready = new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(canceled());
      const operation = crypto.randomUUID(), connection = connectionGeneration();
      const settle = () => {
        if (this.pieces.failed !== undefined) reject(this.pieces.failed);
        else if (this.whole || this.pieces.list.length || this.pieces.ended) resolve(this);
      };
      const unwatch = this.pieces.watch(settle);
      const drop = backend.onEvent(e => {
        if (e.type !== "speech_piece" || e.operation !== operation || connection !== connectionGeneration()) return;
        this.pieces.add(e.seq, e.sample_rate, e.format, e.audio, e.pause);
      });
      const abort = () => {
        if (connection === connectionGeneration()) void backend.call({ method: "cancel_voice", params: { operation } }, new AbortController().signal).catch(() => {});
        this.pieces.fail(canceled());
      };
      signal?.addEventListener("abort", abort, { once: true });
      const request = { method: "speak", params: { text, ...(engine ? { engine } : {}), operation, stream: true, ...(answer ? { reply: answer } : {}) } } as Request;
      backend.call<SpeechAudio>(request, signal).then(reply => {
        if (reply.audio) { this.whole = { audio: reply.audio, mime: reply.mime }; settle(); }
        else this.pieces.end(reply.pieces ?? 0);
      }, error => this.pieces.fail(error)).finally(() => { drop(); unwatch(); signal?.removeEventListener("abort", abort); });
    });
    // A sentence prepared ahead may be dropped before anyone waits for it.
    void this.ready.catch(() => {});
  }
  /** The same sentence again, whole: after its stream broke part-way. */
  async again(): Promise<Whole> {
    if (this.signal?.aborted) throw canceled();
    const operation = crypto.randomUUID(), connection = connectionGeneration();
    const abort = () => { if (connection === connectionGeneration()) void backend.call({ method: "cancel_voice", params: { operation } }, new AbortController().signal).catch(() => {}); };
    this.signal?.addEventListener("abort", abort, { once: true });
    try {
      const request = { method: "speak", params: { text: this.text, ...(this.engine ? { engine: this.engine } : {}), operation, ...(this.answer ? { reply: this.answer } : {}) } } as Request;
      const reply = await backend.call<SpeechAudio>(request, this.signal);
      return { audio: reply.audio, mime: reply.mime };
    } finally { this.signal?.removeEventListener("abort", abort); }
  }
  /** Every piece as one WAV file, once the sentence is complete: for a
   * device whose sound card can't be scheduled right now. */
  wav(): Promise<Whole> {
    return new Promise((resolve, reject) => {
      const look = () => {
        const p = this.pieces;
        if (p.failed !== undefined) { unwatch(); return reject(p.failed); }
        if (!p.ended) return;
        unwatch();
        const rate = p.list[0]?.rate ?? 24_000, count = p.list.reduce((n, piece) => n + piece.samples.length, 0);
        const bytes = new Uint8Array(44 + count * 2), view = new DataView(bytes.buffer);
        const tag = (at: number, text: string) => { for (let i = 0; i < text.length; i++) bytes[at + i] = text.charCodeAt(i); };
        tag(0, "RIFF"); view.setUint32(4, 36 + count * 2, true); tag(8, "WAVEfmt "); view.setUint32(16, 16, true);
        view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
        view.setUint16(32, 2, true); view.setUint16(34, 16, true); tag(36, "data"); view.setUint32(40, count * 2, true);
        let at = 44;
        for (const piece of p.list) for (const sample of piece.samples) { view.setInt16(at, Math.max(-32768, Math.min(32767, Math.round(sample * 32768))), true); at += 2; }
        let binary = "";
        for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        resolve({ audio: btoa(binary), mime: "audio/wav" });
      };
      const unwatch = this.pieces.watch(look);
      look();
    });
  }
}

/** Ask for `text` as speech; resolves once there is something to play. */
export function speakLine(text: string, engine: string | undefined, answer: string | undefined, signal?: AbortSignal): Promise<Speech> {
  return new Speech(text, engine, signal, answer).ready;
}

/** The sound card as the piece player needs it. `meter` gets the node to
 * read the level from while the sentence plays. */
export function webOutput(context: AudioContext, meter: (node?: AnalyserNode) => void): Output & { close(): void; soften(value: boolean): void } {
  const gain = context.createGain(), level = context.createGain(), analyser = context.createAnalyser();
  analyser.fftSize = 16384; gain.gain.value = 0;
  // The meter reads the sound as it is played, lowered or not.
  gain.connect(level); level.connect(analyser); analyser.connect(context.destination);
  meter(analyser);
  const buffers = new WeakMap<Piece, AudioBuffer>();
  let played = false, stopAt = 0;
  return {
    now: () => context.currentTime,
    play(piece, when, offset) {
      played = true;
      let buffer = buffers.get(piece);
      if (!buffer) {
        // The piece's own rate: the sound card's resampling keeps pieces back to back.
        buffer = context.createBuffer(1, piece.samples.length, piece.rate);
        buffer.getChannelData(0).set(piece.samples);
        buffers.set(piece, buffer);
      }
      const node = context.createBufferSource();
      node.buffer = buffer; node.connect(gain); node.start(when, offset);
      node.onended = () => node.disconnect();
      return () => node.stop(Math.max(context.currentTime, stopAt));
    },
    fade(up, gently) {
      const now = context.currentTime;
      // Let the audio clock finish the fade even on a busy page. Bring
      // the sound back with the first samples, not during scheduling.
      const at = up && gently ? Math.max(stopAt, now + lead) : now;
      gain.gain.cancelScheduledValues(at);
      gain.gain.setTargetAtTime(up ? 1 : 0, at, gently ? (up ? .016 : fadeOut / 5) : .003);
      stopAt = up ? 0 : now + (gently ? fadeOut : .012);
    },
    soften(value) {
      level.gain.cancelScheduledValues(context.currentTime);
      // A sentence that begins while the reply is lowered starts at that
      // level: a slide from full would land in its first word.
      if (!played) level.gain.setValueAtTime(value ? duckLevel : 1, context.currentTime);
      else level.gain.setTargetAtTime(value ? duckLevel : 1, context.currentTime, value ? .018 : .05);
    },
    close() { meter(undefined); gain.disconnect(); level.disconnect(); analyser.disconnect(); },
  };
}
