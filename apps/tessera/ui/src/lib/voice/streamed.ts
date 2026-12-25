// Streamed speech without a network or a sound card: the pieces of one
// sentence as they arrive, and when each one is played.
//
// The server sends a sentence only once the audio in hand covers the time its
// voice still needs, so the listener normally never runs out. If they do
// anyway (a stalled phone link), nothing stutters: the player finishes the
// phrase it is in, waits once at a pause between phrases if one is in hand,
// and goes on when the rest of the sentence is here.

export interface Whole { audio: string; mime: string }
export interface Piece { samples: Float32Array; rate: number; pause: boolean; at: number; seconds: number }

// A piece is at most half a second (base64 of 48 kHz, 16 bit: 64,000
// characters); a sentence at most the server's own two minutes.
// Also bound the number of audio nodes, even for one-sample pieces.
const pieceChars = 64_000, longest = 130, mostPieces = 400;
const notSpeech = "The server sent something that isn't speech.";

/** The pieces of one sentence, in order, as the server sends them. */
export class Pieces {
  readonly list: Piece[] = [];
  /** Seconds of speech here so far. */
  seconds = 0;
  /** Every piece is here. */
  ended = false;
  failed?: unknown;
  private watchers = new Set<() => void>();
  watch(fn: () => void): () => void { this.watchers.add(fn); return () => this.watchers.delete(fn); }
  private changed() { for (const fn of [...this.watchers]) fn(); }
  /** Take piece `seq`. Anything out of order or out of bounds fails the sentence. */
  add(seq: number, rate: number, format: string, audio: string, pause = false): boolean {
    if (this.ended || this.failed !== undefined) return false;
    if (seq !== this.list.length || seq >= mostPieces || format !== "pcm16" || !Number.isInteger(rate) || rate < 8000 || rate > 48_000
        || typeof audio !== "string" || !audio.length || audio.length > pieceChars) { this.fail(new Error(notSpeech)); return false; }
    let bytes: string;
    try { bytes = atob(audio); } catch { this.fail(new Error(notSpeech)); return false; }
    if (bytes.length % 2) { this.fail(new Error(notSpeech)); return false; }
    const samples = new Float32Array(bytes.length / 2);
    for (let i = 0; i < samples.length; i++) {
      const value = bytes.charCodeAt(2 * i) | (bytes.charCodeAt(2 * i + 1) << 8);
      samples[i] = (value >= 0x8000 ? value - 0x10000 : value) / 0x8000;
    }
    const seconds = samples.length / rate;
    if (this.seconds + seconds > longest) { this.fail(new Error(notSpeech)); return false; }
    this.list.push({ samples, rate, pause: !!pause, at: this.seconds, seconds });
    this.seconds += seconds;
    this.changed();
    return true;
  }
  /** The reply ended the pieces; `count` is how many the server sent. */
  end(count: number) {
    if (this.ended || this.failed !== undefined) return;
    if (count !== this.list.length) return this.fail(new Error("Part of the speech did not arrive."));
    this.ended = true; this.changed();
  }
  fail(error: unknown) {
    if (this.ended || this.failed !== undefined) return;
    this.failed = error ?? new Error("Speech failed."); this.changed();
  }
}

/** What the player needs of a sound card: its clock, and one piece played
 * from `offset` seconds into it at `when` on that clock. The returned
 * function stops that piece. */
export interface Output {
  now(): number;
  play(piece: Piece, when: number, offset: number): () => void;
  /** Bring the sound up, or down just before pieces are stopped (no click).
   * `gently`: the longer fade into and out of a hold. */
  fade(up: boolean, gently?: boolean): void;
}

// A sentence starts with this much in hand (or all of it): one late packet
// or timer isn't heard. The server already held back what its voice needs.
export const startBuffer = 0.12;
// Pieces are scheduled this far ahead of the clock.
export const lead = 0.03, fadeOut = .07;
// With less than this in hand and more to come, the player is running dry.
export const low = 0.3;
const tiny = 1e-4;

export interface Trace {
  /** Each stretch of sound: [clock time it began, seconds of the sentence it began at, seconds played]. */
  runs: [number, number, number][];
  /** Each silence after the start: where in the sentence, how long, and whether at a pause between phrases. */
  waits: { at: number; ms: number; pause: boolean; held: boolean }[];
}

/** Plays the pieces of one sentence back to back. */
export class Player {
  readonly trace: Trace = { runs: [], waits: [] };
  private base = 0;
  private position = 0;
  private next = 0;
  private running = false;
  private held = false;
  private over = false;
  // Ran dry once: go on only with the rest of the sentence.
  private waited = false;
  // Where playback will wait (seconds of the sentence), and whether that is a pause.
  private stopAt?: number;
  private atPause = false;
  private silentSince?: { clock: number; pause: boolean; held: boolean };
  private live: { stop: () => void; index: number }[] = [];
  private drop: () => void;
  constructor(private pieces: Pieces, private out: Output, private hooks: { started(): void; done(error?: unknown): void }) {
    this.drop = pieces.watch(() => this.tick());
  }
  /** Seconds of the sentence the listener has heard. */
  played(): number {
    return this.running ? Math.max(0, Math.min(this.scheduled(), this.out.now() - this.base)) : this.position;
  }
  private scheduled() { const last = this.pieces.list[this.next - 1]; return last ? last.at + last.seconds : 0; }
  private finish(error?: unknown) {
    if (this.over) return;
    this.over = true; this.silence(); this.drop();
    this.hooks.done(error);
  }
  private silence() {
    if (this.live.length) this.out.fade(false, this.silentSince?.held);
    for (const piece of this.live) piece.stop();
    this.live = [];
  }
  /** Sound stops at `at` seconds of the sentence. */
  private rest(at: number, pause: boolean, held: boolean) {
    const run = this.trace.runs.at(-1);
    if (run) run[2] = Math.max(0, at - run[1]);
    this.silentSince = { clock: this.base + at, pause, held };
    this.position = at; this.running = false; this.stopAt = undefined;
    this.silence();
  }
  private start(now: number) {
    // Quiet samples can be a consonant. Fade back in exactly where we faded out.
    const rest = this.silentSince, from = this.position;
    if (rest?.held) now = Math.max(now, rest.clock + fadeOut - lead);
    this.base = now + lead - from; this.running = true;
    this.next = this.pieces.list.findIndex(piece => piece.at + piece.seconds > from + tiny);
    if (this.next < 0) this.next = this.pieces.list.length;
    if (rest) {
      this.trace.waits.push({ at: from, ms: Math.round((now + lead - rest.clock) * 1000), pause: rest.pause, held: rest.held });
      this.silentSince = undefined;
    }
    this.trace.runs.push([now + lead, from, 0]);
    this.out.fade(true, rest?.held);
    // Each time the sound begins: at the start, after a hold, after a wait.
    this.hooks.started();
  }
  private schedule(now: number): boolean {
    const list = this.pieces.list;
    for (; this.next < list.length; this.next++) {
      const piece = list[this.next], from = Math.max(piece.at, this.position);
      // Never into the past: a late piece would overlap the next one.
      if (this.base + from < now - tiny) return false;
      this.live.push({ stop: this.out.play(piece, this.base + from, from - piece.at), index: this.next });
    }
    const run = this.trace.runs.at(-1);
    if (run) run[2] = this.scheduled() - run[1];
    return true;
  }
  /** Look again: on each arrival, and on the caller's timer. */
  tick(): void {
    if (this.over) return;
    const p = this.pieces;
    if (p.failed !== undefined) return this.finish(p.failed);
    if (this.held) return;
    const now = this.out.now();
    if (!this.running) {
      const have = p.seconds - this.position;
      if (p.ended && have <= tiny) return this.finish();
      if (!(p.ended || (!this.waited && have >= startBuffer))) return;
      this.start(now);
    }
    this.live = this.live.filter(piece => this.base + p.list[piece.index].at + p.list[piece.index].seconds > now);
    if (this.stopAt !== undefined) {
      // The rest arrived before the wait began: no wait after all.
      if (p.ended) this.stopAt = undefined;
      else {
        if (now >= this.base + this.stopAt) { this.waited = true; this.rest(this.stopAt, this.atPause, false); }
        return;
      }
    }
    if (!this.schedule(now)) {
      // Ran dry before these arrived: wait for the rest, once.
      this.waited = true; this.rest(this.scheduled(), !!p.list[this.next - 1]?.pause, false);
      return this.tick();
    }
    const end = this.base + p.seconds;
    if (p.ended) { if (now >= end) this.finish(); return; }
    if (now >= end) { this.waited = true; this.rest(p.seconds, !!p.list.at(-1)?.pause, false); return; }
    if (end - now >= low) return;
    // Running dry: the last pause between phrases still ahead is where to wait.
    for (let k = this.next - 1; k >= 0; k--) {
      const piece = p.list[k], ends = piece.at + piece.seconds;
      if (this.base + ends <= now) break;
      if (!piece.pause) continue;
      for (const later of this.live.filter(l => l.index > k)) later.stop();
      this.live = this.live.filter(l => l.index <= k);
      this.next = k + 1; this.stopAt = ends; this.atPause = true;
      const run = this.trace.runs.at(-1);
      if (run) run[2] = ends - run[1];
      return;
    }
  }
  /** Hold at the start of the fade, or go on from the nearest gap. */
  hold(value: boolean) {
    if (this.over || value === this.held) return;
    if (value) {
      if (this.running) this.rest(this.played(), false, true);
      this.held = true;
    } else { this.held = false; this.tick(); }
  }
  stop() { if (this.over) return; this.over = true; this.silence(); this.drop(); }
}
