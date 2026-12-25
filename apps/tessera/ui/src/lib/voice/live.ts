import { backend } from "../backend";
import { connectionGeneration } from "../connectionGeneration";
import type { Event } from "../../proto/Event";
import type { ListenFormat } from "../../proto/ListenFormat";
import type { Request } from "../../proto/Request";
import type { Transcript } from "../../proto/Transcript";
import type { Recorder } from "../voice";

// The server bounds a careful final hearing (service up to ~40 s for a
// two-minute dictation, then its own engine up to 6 s); past this the
// recording is transcribed instead.
export const refineWaitMs = 50_000;
const code = (e: unknown) => e && typeof e === "object" && "code" in e ? e.code : undefined;

type LiveWords = Extract<Event, { type: "listen_words" }>;
type LiveRequest = Extract<Request, { method: "listen_start" | "listen_audio" | "listen_end" }>;

export class LiveListen {
  private operation = crypto.randomUUID();
  private connection = connectionGeneration();
  private seq = 0;
  private cursor?: number;
  private work?: Promise<unknown>;
  private chunkMs = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private drop: () => void;
  private closed = false;
  private ending = false;
  private abort = new AbortController();
  private prewarmed = false;
  private settled = "";

  constructor(private recorder: Recorder, private language: string, words: (e: LiveWords) => void, private failed: () => void, onset?: number) {
    this.cursor = onset;
    this.drop = backend.onEvent(e => {
      if (e.type !== "listen_words" || e.operation !== this.operation || !this.started || this.closed || this.ending || this.connection !== connectionGeneration()) return;
      if (typeof e.text !== "string" || e.text.length > 16_384 || !Number.isInteger(e.stable)) return;
      if (!e.text) { this.settled = ""; words({ ...e, stable: 0 }); return; }
      if (!e.text.startsWith(this.settled)) return;
      let stable = Math.max(this.settled.length, Math.min(e.text.length, e.stable));
      // Never split a surrogate pair, even with a malformed stable count.
      if (/[\uDC00-\uDFFF]/.test(e.text.charAt(stable))) stable--;
      this.settled = e.text.slice(0, stable);
      words({ ...e, stable });
    });
    this.work = this.open(!this.started).catch(() => this.fail()).finally(() => { this.work = undefined; this.pump(); });
  }

  private async open(prewarm: boolean): Promise<void> {
    const start = () => this.rpc<ListenFormat>({ method: "listen_start", params: { operation: this.operation, language: this.language, refine: true, ...(prewarm ? { prewarm } : {}) } }, 900);
    let config;
    try { config = await start(); }
    catch (e) {
      if (code(e) !== "busy") throw e;
      if (prewarm) {
        if (this.started) return this.open(false);
        throw e;
      }
      // A waiting worker keeps its slot until it has stopped. Retry once.
      await new Promise(r => setTimeout(r, 120));
      config = await start();
    }
    if (config.sample_rate !== 16000 || config.chunk_ms !== 100) throw new Error("Live speech format unavailable");
    this.prewarmed = prewarm;
    this.chunkMs = config.chunk_ms;
  }

  get started() { return this.cursor !== undefined; }
  begin(onset: number) { this.cursor ??= onset; this.pump(); }

  pump() {
    if (!this.started || !this.chunkMs || this.work || this.closed || this.ending) return;
    try {
      // Send the onset promptly, then catch up in batches after a slow ack.
      const chunk = this.recorder.pcm(this.cursor, this.chunkMs, false, this.seq ? 4 : 1);
      if (!chunk) return;
      this.work = this.pumpAudio(chunk).catch(() => this.fail()).finally(() => { this.work = undefined; this.pump(); });
    } catch { this.fail(); }
  }

  private async pumpAudio(chunk: { audio: string; next: number }) {
    this.cursor = chunk.next;
    const waiting = this.prewarmed && this.seq === 0;
    try { await this.audio(chunk.audio); }
    catch (e) {
      // A speculative worker may have yielded before it saw any audio.
      // Only a known rejection is safe to retry, and only before ending.
      if (!waiting || this.ending || !["not_found", "provider"].includes(String(code(e)))) throw e;
      await this.open(false);
      this.seq = 0;
      await this.audio(chunk.audio);
    }
  }

  /** The phrase's final words. With `refine` the server may hear the whole
   * phrase again more carefully (a second or so, longer for long dictation,
   * bounded on the server), using `session`'s names and terms. */
  async end(refine?: { session?: string }): Promise<Transcript | undefined> {
    if (this.closed) return;
    // Snapshot just the unsent tail before dictation releases the recorder.
    this.ending = true;
    const tail: string[] = [];
    try {
      for (let i = 0; i < 5; i++) {
        const chunk = this.recorder.pcm(this.cursor, 100, true);
        if (!chunk) break;
        this.cursor = chunk.next; tail.push(chunk.audio);
      }
      // A capped flush must not turn a truncated instruction into a final.
      if ((this.cursor ?? this.recorder.tailStart(0)) !== this.recorder.position) throw new Error("Live speech missed audio");
      await this.work;
      if (this.closed) return;
      for (const audio of tail) await this.audio(audio);
      const params = refine ? { operation: this.operation, refine: true, ...(refine.session ? { session: refine.session } : {}) } : { operation: this.operation };
      const result = await this.rpc<Transcript>({ method: "listen_end", params }, refine ? refineWaitMs : 1200);
      if (this.closed || typeof result.text !== "string" || result.text.length > 16_384) throw new Error("Live speech result unavailable");
      this.close(false);
      return result;
    } catch { this.fail(); }
  }

  close(cancel = true) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.abort.abort(); this.drop();
    if (cancel && this.connection === connectionGeneration()) {
      void backend.call({ method: "cancel_voice", params: { operation: this.operation } }, new AbortController().signal).catch(() => {});
    }
  }
  private fail() { if (!this.closed) { this.close(); this.failed(); } }
  private audio(audio: string) { return this.rpc<null>({ method: "listen_audio", params: { operation: this.operation, seq: this.seq++, audio } }, 750); }
  private async rpc<T>(request: LiveRequest, ms: number): Promise<T> {
    if (this.closed || this.connection !== connectionGeneration()) throw new Error("Voice ended");
    const signal = this.abort.signal;
    const work = backend.call<T>(request, signal);
    let cancel!: () => void;
    try {
      return await Promise.race([work, new Promise<never>((_, reject) => {
        cancel = () => reject(new Error("Live speech stopped"));
        signal.addEventListener("abort", cancel, { once: true });
        this.timer = setTimeout(cancel, ms);
      })]);
    } finally { clearTimeout(this.timer); signal.removeEventListener("abort", cancel); }
  }
}
