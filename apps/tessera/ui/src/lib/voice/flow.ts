// Pure parts of the conversation, also exercised without a microphone.
import { lexBlocks } from "../markdown";
export type Phase = "idle" | "starting" | "listening" | "sending" | "waiting" | "speaking" | "paused" | "approval";
export interface View {
  phase: Phase; conversation: boolean; level: number; note: string;
  useDevice?: () => Promise<void>; retry?: () => Promise<void>;
  mic?: boolean; live?: { settled: string; forming: string };
  muted?: boolean; reopening?: boolean; heard?: string; caption?: string;
}
export const idle = (): View => ({ phase: "idle", conversation: false, level: 0, note: "" });

export function compose(prefix: string, text: string, suffix: string): string {
  return `${prefix}${prefix && text && !/\s$/.test(prefix) ? " " : ""}${text}${text && suffix && !/^\s/.test(suffix) ? " " : ""}${suffix}`;
}

// These endings often need their object, another list item, or a second clause.
const openEnding = /[,;:…]$|\b(?:and|but|or|because|so|to|of|the|a|an|my|your|their|our|know|like|want|is|are|was|were|would|could|should|will|has|have|that|which|what|why|how|if|when|where|whether|with|without|for|about|from|in|on|at|by|before|after|until|into|than|up|uh|um|first|second|third|next|one|two|three|four|five|six|seven|eight|nine|ten)[.!?]?$/iu;
const finishedUncertainty = /^i don[’']?t know[.!?]?$/i;
const listCue = /(?:\blist\b(?!\s+(?:is|was|has|looks)\b)|^(?:add|buy|pick up|pack|bring)\b).+(?<![.!?])$/i;

// More than three ordinary frames missing is not observed speech.
const frameGap = 120;
export class Pauses {
  private consecutive = 0;
  private last = 0;
  private first = 0;
  private voiced = 0;
  private previous = 0;
  private priorPause = false;
  reset() { this.consecutive = this.last = this.first = this.voiced = this.previous = 0; this.priorPause = false; }
  tick(level: number, now: number, playing = false, text = "", endpoint = false, output = 0, english = true, frame = 40): { interrupt: boolean; finish: boolean; discard: boolean } {
    if (this.previous && (now < this.previous || now - this.previous > frameGap + frame)) {
      this.consecutive = 0;
      if (level > .12 && !this.candidate) this.reset();
    }
    this.previous = now;
    if (level > (playing ? Math.max(.18, output * .45) : .12)) {
      this.consecutive += frame;
      if (!this.first) this.first = now;
      if (this.last && now - this.last >= 360) this.priorPause = true;
      this.last = now;
      this.voiced += frame;
    } else this.consecutive = 0;
    const gap = now - this.last;
    const words = text.trim().replace(/["”')\]]+$/u, "");
    const count = words.match(/[\p{L}\p{N}]+(?:[’'][\p{L}\p{N}]+)*/gu)?.length ?? 0;
    const hasWords = count > 0;
    const open = openEnding.test(words) || /\.{2,}$/.test(words) || listCue.test(words)
      || /^(?:(?:number )?(?:one|first)|firstly)\b/i.test(words) && !/\b(?:second|two|next)\b/i.test(words);
    // An endpoint may be late. It can only help a complete thought that has
    // already met a local quiet floor, never a short reply or an open clause.
    const pause = !english || !hasWords ? 1000 : finishedUncertainty.test(words) ? 720 : open || count <= 3 ? 1360
      : count <= 5 || this.priorPause ? 1000 : endpoint ? 680 : 720;
    return {
      interrupt: this.consecutive >= 120,
      finish: this.voiced >= (hasWords ? 80 : 240) && (gap >= pause || now - this.first >= 120000),
      discard: this.voiced > 0 && this.voiced < (hasWords ? 80 : 240) && gap >= (playing ? 460 : 1000),
    };
  }
  get heard() { return this.voiced > 0; }
  get hasSpeech() { return this.voiced >= 240; }
  get speechAt() { return this.first; }
  get lastVoice() { return this.last; }
  get candidate() { return this.voiced >= 120; }
}


// Closing quotes and brackets belong to the sentence they close.
const closers = `"'”’»)\\]」』`;
const ending = new RegExp(`[。！？][${closers}]*|[.!?…]+[${closers}]*(?=\\s|$)|\\n`, "gu");
// A full stop after these is part of a name or a reference, not the end.
const titles = new Set(["mr", "mrs", "ms", "dr", "prof", "st", "sr", "sra", "srta", "jr", "mt", "gen", "gov", "capt", "lt", "col", "sgt", "rev", "hon", "vs", "approx", "hr", "fr", "dra", "mme", "mlle", "dott", "sig"]);
const numberTitles = new Set(["no", "nr", "p", "pp", "fig", "vol", "ch", "art", "sec", "op"]);
const listLine = /^\s*(?:[-+*•]|\d+[.)])\s|^\s{0,3}#{1,6}\s/;

/** Where the first confirmed sentence ends (after one following space), or 0.
 * A stop at the end of a stream waits after a number, an initial, a title or
 * dots: the next delta may turn "3." into "3.50" or "e." into "e.g.".
 * Lower-case after a stop means it was not one. */
function boundary(rest: string, final: boolean): number {
  ending.lastIndex = 0;
  for (let m; (m = ending.exec(rest));) {
    const at = m.index, lineStart = rest.lastIndexOf("\n", at - 1) + 1;
    let after = at + m[0].length;
    if (m[0] === "\n") {
      const line = rest.slice(lineStart, at), next = rest.slice(after);
      if (!line.trim()) continue;
      if (next.startsWith("\n")) return after + 1;
      // List items and headings end with their line; other line breaks are soft.
      if (listLine.test(line) || listLine.test(next)) return after;
      continue;
    }
    if (/^[。！？]/u.test(m[0])) return after;
    const before = rest.slice(lineStart, at), prev = (/[\p{L}\p{N}]+$/u.exec(before)?.[0] ?? "").toLowerCase();
    const follow = /^\s*(\S)/u.exec(rest.slice(after))?.[1];
    const dot = m[0][0] === "." && m[0][1] !== ".";
    const short = dot && (/^\p{L}$/u.test(prev) || titles.has(prev));
    if (after === rest.length && !final) {
      return short || m[0].startsWith("..") || (m[0][0] === "." && (/\p{N}$/u.test(prev) || /^\s*\d+$/.test(before))) ? 0 : after;
    }
    if (follow === undefined) { if (short && !final) return 0; }
    else if (/\p{Ll}/u.test(follow)) continue;
    else if (dot && (/^\s*\d+$/.test(before) || short || (/\p{N}/u.test(follow) && numberTitles.has(prev)))) continue;
    if (/\s/.test(rest[after] ?? "")) after++;
    return after;
  }
  return 0;
}

/** Cut a very long run without a sentence end at a clause, else a space. */
function longCut(rest: string): number {
  const head = rest.slice(0, 600);
  const clause = Math.max(head.lastIndexOf(", "), head.lastIndexOf("; "), head.lastIndexOf(": "));
  if (clause > 100) return clause + 2;
  const space = head.lastIndexOf(" ");
  return space > 100 ? space + 1 : 600;
}

/** Clean first clauses can start playback early; the rest follows by sentence. */
export function sentence(text: string, final: boolean, opening = false): { text: string; used: number } | null {
  let blockAt: number | undefined;
  // Match the chat's block rules, including GFM tables without outer bars.
  if (/[|`~\t]|^ {4}|\n {4}/.test(text)) {
    let offset = 0;
    for (const token of lexBlocks(text)) {
      if (token.type === "table" || token.type === "code") {
        if (text.slice(0, offset).trim()) { blockAt = offset; break; }
        const end = offset + token.raw.length;
        const fence = /^ {0,3}(`{3,}|~{3,})/.exec(token.raw);
        const closed = fence && token.raw.trimEnd().split("\n").slice(1).some(line => new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},} *$`).test(line));
        if (!final && !closed && !text.slice(end).trim()) return null;
        return { text: token.type === "table" ? "The table is in the chat." : "The code is in the chat.", used: end };
      }
      offset += token.raw.length;
    }
    // The separator may be in the next delta. Never read a tentative header.
    if (blockAt === undefined && !final && text.trimStart().split("\n", 1)[0].includes("|") && text.trimEnd().split("\n").length < 3) return null;
  }
  const rest = text.replace(/`[^`\n]*`|\[[^\]\n]*\]\([^\n)]*\)|https?:\/\/[^\s<>]+/gi, (s) => s.replace(/[.!?]/g, (c, i) => i === s.length - 1 && s.startsWith('http') ? c : ' '));
  let used = boundary(rest, final) || (final ? text.length : 0);
  if (opening) {
    // Only a plain, fairly short lead-in with its own verb and a natural
    // pause. Avoid cutting labels, numbers, links, lists and Markdown. The
    // comma stays, so the voice keeps the rise of an unfinished sentence.
    const lead = /^\s*([\p{L}][\p{L}\p{N} ’'\-]{15,78})[,;][ \t]+(?=\p{L})/u.exec(rest);
    if (lead && /\b(?:am|is|are|was|were|has|have|can|will|keeps|means|works|looks|makes|need|see|know|think|found)\b/i.test(lead[1]) && (!used || lead[0].length < used)) {
      return { text: `${lead[1]},`, used: lead[0].length };
    }
    // Most connectors can live inside a name, a number or another phrase.
    // Without punctuation, only break before a strong clause boundary.
    const plain = /^\s*((?:[\p{L}]+(?:[’'][\p{L}]+)?[ \t]+){8,12}?)(because|although|whereas)[ \t]+(?=\p{Ll}+[ \t])/u.exec(text);
    if (plain && /\p{Ll}+[ \t]+$/u.test(plain[1]) && !/\p{Lu}\p{L}*[ \t]+$/u.test(plain[1])
        && (!used || plain[1].length < used)) {
      return { text: plain[1].trim(), used: plain[1].length };
    }
  }
  if (blockAt !== undefined && (!used || blockAt < used)) used = blockAt;
  if ((!used || used > 600) && text.length > 600) used = longCut(rest);
  return used ? { text: text.slice(0, used), used } : null;
}

function site(link: string): string {
  try {
    const host = new URL(link).hostname.replace(/^www\./i, '');
    return /^(?:[\d.]+|\[.*\])$/.test(host) ? 'a link' : host || 'a link';
  } catch { return 'a link'; }
}
/** A link's own words, unless they are an address or a bare "here". */
function linkName(label: string, link: string): string {
  const name = label.replace(/[*_`~]/g, "").trim();
  return !name || /^(?:https?:\/\/|www\.)|^\S*[./]\S*$/i.test(name) || (!/\s/.test(name) && name.length <= 4) ? site(link) : name;
}
/** Short plain names in code marks are read; commands and symbols are not. */
function codeName(code: string): string {
  const name = code.trim();
  return /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,30}$/u.test(name) && name.split(/\s+/).length <= 3 && /\p{L}/u.test(name) ? name : "the code in the chat";
}
const htmlTag = /<\/?(?:br|p|div|span|b|i|em|strong|u|s|kbd|sub|sup|small|mark|code|pre|details|summary|a|img)\b[^<>\n]*>/gi;
const arrows = /\s*(?:[←-⇿⟰-⟿⤀-⥿⬀-⬯➔-➿]|-+>|=+>|<-+)\s*/gu;
const pictures = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\u{FE0E}\u{FE0F}\u{200D}\u{20E3}]/gu;
const endMark = /[.!?:;,…。！？]["'”’»)\]]*$/u;
// English names for an amount written with a leading currency sign.
const money: Record<string, [string, string, string, string]> = {
  "$": ["dollar", "dollars", "cent", "cents"], "€": ["euro", "euros", "cent", "cents"], "£": ["pound", "pounds", "penny", "pence"],
};
const scales: Record<string, string> = { k: "thousand", m: "million", mn: "million", b: "billion", bn: "billion", t: "trillion", tn: "trillion" };
// A whole amount only: not inside a word ("US$5", "$PATH"), not a range
// ("$5-10"), not a number that goes on ("$1,24", "$5,5").
const amount = /(^|[^\p{L}\p{N}$€£])([$€£])(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?:\s?(thousand|million|billion|trillion)|(k|mn?|bn?|tn?))?(?![\p{L}\p{N}]|[.,]\d|\s?[-–]\s?\d)/giu;
/** "$1,249.50" is read "1,249 dollars and 50 cents"; anything odd stays as written. */
function sayMoney(text: string): string {
  return text.replace(amount, (all, lead: string, sign: string, whole: string, part: string | undefined, word?: string, short?: string) => {
    const [one, many, small, smalls] = money[sign];
    const scale = word?.toLowerCase() ?? (short ? scales[short.toLowerCase()] : undefined);
    if (scale) return `${lead}${whole}${part === undefined ? "" : `.${part}`} ${scale} ${many}`;
    if (part !== undefined && part.length > 2) return all;
    const units = Number(whole.replace(/,/g, "")), cents = part === undefined ? 0 : Number(part.padEnd(2, "0"));
    const big = units ? `${whole} ${units === 1 ? one : many}` : "", little = cents ? `${cents} ${cents === 1 ? small : smalls}` : "";
    return lead + (big && little ? `${big} and ${little}` : big || little || `0 ${many}`);
  });
}

/** What a voice should say for a piece of the answer: no Markdown marks,
 * code, tables, raw addresses, pictures or stray symbols. Words for symbols
 * are only added in English; other languages keep them for their own voice. */
export function spoken(text: string, language = "en"): string {
  const english = /^en(?:-|$)/i.test(language);
  const lines = text.replace(/(`{3,}|~{3,})[\s\S]*?(?:\1|$)/g, "\nThe code is in the chat.\n")
    .replace(htmlTag, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "\nAn image is in the chat.\n")
    .replace(/\[\^[^\]\s]*\]/g, "")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)[^)]*\)/gi, (_, label, link) => linkName(label, link))
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/[^\s<>]+/gi, s => site(s.replace(/[.,!?;:)]+$/, '')) + (s.match(/[.,!?;:)]+$/)?.[0] ?? ''))
    .replace(/`([^`\n]+)`/g, (_, code: string) => codeName(code))
    .split("\n");
  let said = lines.map(raw => {
    let line = raw.replace(/^\s*(?:>\s?)+/, "");
    const mark = /^\s{0,3}#{1,6}\s+|^\s*(?:[-+*•]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/.exec(line);
    if (mark) line = line.slice(mark[0].length).replace(/\s+#+\s*$/, "");
    line = line.trim();
    // A heading or a list item ends with its line: give the voice that pause.
    if (mark && /[\p{L}\p{N}]/u.test(line) && !endMark.test(line.replace(/[*_~`]+$/, ""))) line += ".";
    return line;
  }).join(" ")
    .replace(arrows, ", ")
    .replace(/(\*\*|__)(?=\S)([^\n]*?\S)\1/g, "$2")
    .replace(/~~(?=\S)([^\n]*?\S)~~/g, "$1")
    .replace(/(^|[^\p{L}\p{N}*_])[*_](?=\S)([^*_\n]*?\S)[*_](?![\p{L}\p{N}])/gu, "$1$2")
    .replace(/([\p{L}\p{N}])_(?=[\p{L}\p{N}])/gu, "$1 ")
    .replace(pictures, "")
    .replace(/\s*[•·▪◦‣]\s*/g, ", ")
    .replace(/(\p{L})\/(?=\p{L})/gu, "$1 ");
  said = english
    ? sayMoney(said).replace(/\s*&\s*/g, " and ").replace(/(\d)\s*%/g, "$1 percent").replace(/°\s*C\b/g, " degrees Celsius")
      .replace(/°\s*F\b/g, " degrees Fahrenheit").replace(/°/g, " degrees").replace(/(^|\s)[~≈]\s*(?=\d)/g, "$1about ")
    : said.replace(/(^|\s)[~≈]\s*(?=\d)/g, "$1");
  said = said.replace(/[*_`#|{}\\^~≈[\]]/g, "").replace(/\s+/g, " ").replace(/\s+([,.!?;:])/g, "$1")
    .replace(/([,;:])(?:\s*[,;:])+/g, "$1").replace(/[,;:]\s*([.!?])/g, "$1").replace(/^[\s,;:.]+/, "").trim();
  return /[\p{L}\p{N}]/u.test(said) ? said : "";
}

// Comparable words: case, accents and apostrophes do not matter.
const tokens = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/['’]/g, "").match(/[\p{L}\p{N}]+/gu) ?? [];
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}
/** A recognizer hearing a loudspeaker gets words slightly wrong or cut off. */
function near(a: string, b: string): boolean {
  if (a === b) return true;
  const short = Math.min(a.length, b.length), long = Math.max(a.length, b.length);
  if (short < 4) return false;
  if (short >= 5 && (a.startsWith(b) || b.startsWith(a))) return true;
  return long - short <= 2 && distance(a, b) <= (long >= 7 ? 2 : 1);
}
/** How many heard words appear, in order, within one stretch of what was said. */
function aligned(heard: string[], said: string[]): number {
  let best = 0;
  for (let start = 0; start < said.length && best < heard.length; start++) {
    const end = Math.min(said.length, start + heard.length * 2 + 2);
    let at = start, found = 0;
    for (const word of heard) {
      let k = at;
      while (k < end && !near(word, said[k])) k++;
      if (k < end) { found++; at = k + 1; }
    }
    best = Math.max(best, found);
  }
  return best;
}

/** Ignore the recognizer repeating words coming out of the speaker: most of
 * the heard words, in order, within one stretch of the recently spoken text. */
export function echo(words: string, answer: string): boolean {
  const heard = tokens(words).slice(-30), said = tokens(answer).slice(-200);
  if (!heard.length || !said.length) return false;
  // A lone short word ("no", "ok") is too ambiguous to drop.
  if (heard.length === 1 && heard[0].length <= 2) return false;
  const found = aligned(heard, said);
  return heard.length <= 2 ? found === heard.length : found >= heard.length * .6;
}

/** How long after a sound a recognizer may still report its words. The
 * server's live words came 1.7 to 1.9 s after the sound in recorded calls,
 * and a correction of them a little later still. */
export const echoLag = 3000;

/** What the reply has actually played, and when. Heard words can be the
 * reply's own (its echo from a loudspeaker) only if the reply sounded while
 * they were said. Every decision about echo asks this record: a timer that
 * runs out between two pieces let the reply interrupt itself. A line is
 * added when its first sound plays, never when its audio merely arrives, so
 * the record is the same for whole sentences and for streamed pieces. */
export class Played {
  private lines: { text: string; from: number; until?: number }[] = [];
  /** A line began to sound, or goes on after a hold. */
  start(text: string, now: number) {
    const last = this.lines.at(-1);
    if (last?.text === text && (last.until === undefined || now - last.until < 120_000)) { last.until = undefined; return; }
    if (last && last.until === undefined) last.until = now;
    this.lines.push({ text, from: now });
    // A reply's worth is enough: older lines can no longer be heard.
    this.lines = this.lines.filter(line => line.until === undefined || now - line.until < 120_000).slice(-40);
  }
  /** The sound stopped: the line ended, was held or was cut off. */
  stop(now: number) {
    const last = this.lines.at(-1);
    if (last && last.until === undefined) last.until = now;
  }
  /** When the reply last went quiet, or undefined while a line sounds (or none has). */
  get quietAt(): number | undefined { return this.lines.at(-1)?.until; }
  /** Everything that sounded at or after `since`, in order. */
  since(since: number): string {
    return this.lines.filter(line => line.until === undefined || line.until > since).map(line => line.text).join(" ");
  }
  clear() { this.lines = []; }
}

/** `heard` without the reply's own words. A recognizer listening next to a
 * loudspeaker reports the reply (`said`) in order, with a word wrong here
 * and there, and the person's words among or after it. Stretches of heard
 * words that follow the reply are dropped, and so is a wrong word or a few
 * between two such stretches (misheard echo). What remains is the person's. */
export function stripEcho(heard: string, said: string, outside = false): string {
  const own = tokens(said);
  const words = [...heard.matchAll(/\S+/g)].map(m => ({ raw: m[0], key: tokens(m[0]).join("") })).filter(w => w.key);
  if (!own.length || !words.length) return heard.trim();
  // The longest stretch from heard word `i` that follows the reply from some
  // place, letting one word be wrong, extra or missing at a time.
  const stretch = (i: number): number => {
    let best = 0;
    for (let j = 0; j < own.length; j++) {
      if (!near(words[i].key, own[j])) continue;
      let a = i + 1, b = j + 1, matched = 1, end = i + 1;
      while (a < words.length && b < own.length) {
        if (near(words[a].key, own[b])) { a++; b++; matched++; end = a; continue; }
        // One word wrong ("faced" for "face us"), extra, or missing: go on only if the next one fits.
        if (a + 1 < words.length && b + 1 < own.length && near(words[a + 1].key, own[b + 1])) { a++; b++; continue; }
        if (a + 1 < words.length && near(words[a + 1].key, own[b])) { a++; continue; }
        if (b + 1 < own.length && near(words[a].key, own[b + 1])) { b++; continue; }
        break;
      }
      if (matched >= 2 && end - i > best) best = end - i;
    }
    return best;
  };
  const echoed = new Array<boolean>(words.length).fill(false);
  let last = -1;
  for (let i = 0; i < words.length;) {
    const length = stretch(i);
    // Two words in the reply's order are its echo at the start or right
    // after more of it; alone in the middle of other words, three are.
    const close = i === 0 || (last >= 0 && i - last <= 4);
    if (length >= 3 || (length === 2 && close)) {
      // A few wrong words between two stretches were the reply too.
      if (last >= 0 && i - last <= 4) for (let k = last; k < i; k++) echoed[k] = true;
      for (let k = i; k < i + length; k++) echoed[k] = true;
      i += length; last = i;
    } else i++;
  }
  // `outside`: only what came before the reply's first word or after its
  // last; anything among its words is dropped with them.
  if (outside) for (let k = echoed.indexOf(true), last = echoed.lastIndexOf(true); k >= 0 && k <= last; k++) echoed[k] = true;
  return words.filter((_, i) => !echoed[i]).map(w => w.raw).join(" ");
}

// Sounds a recognizer makes of a cough, a breath or hesitation. One letter
// counts too, in any language; digits never do.
const fillerWords = new Set(["uh", "um", "umm", "uhm", "er", "erm", "ah", "ahm", "eh", "ehm", "oh", "hm", "hmm", "mm", "mmm", "mhm", "huh", "the", "an", "euh"]);
const filler = (w: string) => (w.length < 2 && !/\p{N}/u.test(w)) || fillerWords.has(w);
export const onlyFillers = (text: string) => tokens(text).every(filler);
/** Over the reply, words are the person's only when at least half of them are
 * not words the reply just said: a recognizer that mishears the reply's echo
 * still gets most of its words close to the reply's own. With nothing said,
 * any word that is not a filler counts. */
export function mostlyNew(text: string, said: string): boolean {
  const real = tokens(text).filter(w => !filler(w));
  if (!real.length || !said) return real.length > 0;
  const own = tokens(said);
  const fresh = real.filter(w => !own.some(s => near(w, s)));
  return fresh.length > 0 && fresh.length * 2 >= real.length;
}

/** Lowers the reply while the microphone carries clearly more than the
 * reply's own echo explains: someone may be talking. Words from a
 * recognizer come one to two seconds after the sound, too late to feel
 * heard. A lowered reply that goes on is a soft dip if it was a cough or
 * the room, and room to speak if someone did. The old stutter came from
 * stopping on any loud sound with no idea of the echo: the reply stopped
 * itself. Here nothing happens on sound the echo explains, a short sound
 * only lowers the reply, and only one that goes on may pause it (`talking`).
 * Recognised words still decide whether the reply ends.
 *
 * How much of the reply the microphone hears (a loudspeaker next to it, or
 * nothing with headphones) is learned from the two sounds while only the
 * reply plays, and follows the room. The microphone is compared with the
 * loudest the reply was in the last third of a second, so the delay of a
 * loudspeaker or a room is not taken for a voice.
 *
 * The same looks answer two more questions, from each look's own sound
 * (unsmoothed, so a cough is as short here as it was in the room):
 * `talking`, the extra sound has gone on for long enough that the reply
 * may stop at its spot and wait. And `extraSince` says whether the reply
 * was lowered lately at all, which words left over beside the reply's echo
 * need before they may count as a person's. */
export class Duck {
  /** The reply is lowered now. */
  soft = false;
  /** Extra sound continued into the dip and rose again like speech. */
  talking = false;
  // A coarse device meter can flatten syllables. This still needs words.
  sustained = false;
  // The present stretch of extra sound: when it began to show (`runStart`),
  // when it may really have begun (`runFrom`, see `look`), its latest look
  // with extra sound and how much of it carried extra sound.
  private runFrom = 0;
  private runStart = 0;
  private runLast = 0;
  private runOver = 0;
  // The microphone's last few looks, to find where a stretch really began.
  private heard: { at: number; energy: number }[] = [];
  private extraAt = 0;
  private mic = 0;
  private recent: number[] = [];
  private loud: number[] = [];
  private out = 0;
  private coupling?: number;
  private learned = 0;
  private overSince = 0;
  private softSince = 0;
  private lastOver = 0;
  private previous = 0;
  private sounding = 0;
  reset() { this.rest(); this.learned = 0; this.coupling = undefined; this.extraAt = 0; }
  /** The reply stopped or was held: nothing is lowered any more, and what
   * the microphone carried then (the voice that stopped it) says nothing
   * about the next reply. Only how much of a reply the microphone hears is
   * kept. */
  rest() { this.soft = false; this.overSince = this.softSince = this.lastOver = this.mic = this.out = this.sounding = this.previous = 0; this.recent = []; this.loud = []; this.heard = []; this.endRun(); }
  private endRun() { this.talking = this.sustained = false; this.runFrom = this.runStart = this.runLast = this.runOver = 0; }
  /** Whether the reply's echo can be told from other sound yet. Without
   * that (no microphone level, or a reply that has only just begun) the
   * sound says nothing either way. */
  get judging() { return this.coupling !== undefined && this.learned >= learnEcho; }
  /** Whether the microphone carried clearly more than the reply's echo at
   * or after `since` (enough to lower the reply): something other than the
   * reply was heard. A room's quiet noise under the reply is not that. */
  extraSince(since: number) { return this.extraAt > 0 && this.extraAt >= since; }
  /** One look's own sound against what the echo explains at that moment.
   * While the reply is loud a voice cannot be told from its echo for up to
   * a third of a second (the delay a loudspeaker may have). So when extra
   * sound begins to show and the microphone was already about that loud
   * just before, the stretch is taken to have begun there, at most
   * `runBack` earlier: the start of a voice hidden under the reply. */
  private look(energy: number, limit: number, frame: number, now: number) {
    const extra = energy > limit;
    if (this.runFrom && now - this.runLast > runGap) this.endRun();
    if (extra) {
      if (!this.runFrom) {
        this.runStart = this.runFrom = now - frame;
        for (let i = this.heard.length - 1; i >= 0; i--) {
          const earlier = this.heard[i];
          if (earlier.energy * 8 < energy || this.runStart - earlier.at > runBack) break;
          this.runFrom = earlier.at;
        }
      }
      this.runLast = now; this.runOver += frame;
    }
    this.remember(energy, frame, now);
    return !!this.runFrom && now - this.runFrom >= talkAfter && now - this.runLast <= talkStill
      && this.runOver >= (now - this.runStart) * talkShare;
  }
  private remember(energy: number, frame: number, now: number) {
    this.heard.push({ at: now - frame, energy }); if (this.heard.length > 17) this.heard.shift();
  }
  // While held there's no loudspeaker. The decoder can be seconds behind
  // the mic. Only clear syllables, never a steady level, can bridge that lag.
  hearing(mic: number, frame: number, now: number) {
    this.remember(mic * mic, frame, now);
    return this.heard.length >= 5 && mic > .035 && this.heard.slice(-5, -1).some(x => x.energy * 6 < mic * mic);
  }
  // Two comparable peaks at least 120 ms apart with a 5 dB trough.
  // A clatter followed by small ripples in a fan is only one peak.
  private syllables(now: number, energy: number) {
    let low = Infinity, high = 0;
    for (const h of this.heard) high = Math.max(high, h.energy);
    const floor = Math.max(.035 ** 2, high / 4);
    if (energy < floor) return false;
    for (let i = this.heard.length - 2; i >= 0; i--) {
      const h = this.heard[i];
      // Only a strong vowel can predate the dip. Ordinary speaker peaks
      // before a fan comes on are not its first syllable.
      if ((h.at >= this.softSince - 80 || h.energy > .13 ** 2) && h.at <= now - 160
          && h.energy >= floor && Math.min(h.energy, energy) > 3.2 * low) return true;
      low = Math.min(low, h.energy);
    }
    return false;
  }
  /** How much of the reply's sound the microphone carries, once learned. */
  get share() { return this.coupling === undefined ? undefined : Math.sqrt(this.coupling); }
  /** One look, every 40 ms or so: the microphone's sound and the reply's as
   * it is played (root mean square, 0 to 1). Whether the reply should be
   * soft. */
  tick(mic: number, output: number, now: number, frame = 40): boolean {
    if (this.previous && (now < this.previous || now - this.previous > frameGap + frame)) {
      // Discard unobserved speech, not what we learned about the speaker.
      this.overSince = 0; this.heard = []; this.endRun();
    }
    this.previous = now; this.talking = this.sustained = false;
    // Energies, smoothed over about a fifth of a second.
    this.mic += (mic * mic - this.mic) * .2; this.out += (output * output - this.out) * .2;
    this.recent.push(this.out); if (this.recent.length > 8) this.recent.shift();
    this.loud.push(output * output); if (this.loud.length > 8) this.loud.shift();
    const reply = Math.max(...this.recent);
    if (reply < duckFloor) {
      // The reply is silent (a pause, or over): nothing to compare with.
      this.overSince = this.sounding = 0;
      if (now - this.lastOver >= duckBack) this.soft = false;
      return this.soft;
    }
    // As a piece begins its sound is still rising in this measure while the
    // microphone may still carry what came before: wait before judging.
    this.sounding += frame;
    if (this.sounding < duckSettle) { this.overSince = 0; return this.soft; }
    const ratio = this.mic / reply;
    if (this.coupling === undefined || this.learned < learnEcho) {
      // A delayed batch of microphone frames may see one quiet speaker
      // reading repeated. Don't learn several times full volume from that
      // one look. A genuinely louder room can still raise it below.
      this.coupling = Math.min(1, Math.max(this.coupling ?? 0, ratio)); this.learned += frame;
      return false;
    }
    // A vowel can be over before the average catches up. Two successive
    // looks well beyond even the loudest recent echo can lower, not hold.
    const peak = Math.max(...this.loud);
    // A level present throughout the last half second is background, not
    // extra sound. Don't learn it as a change in loudspeaker volume.
    let room = mic * mic;
    for (const h of this.heard) if (now - h.at <= 520) room = Math.min(room, h.energy);
    const margin = this.heard.length < 12 ? duckMargin : duckMargin + 2 * room;
    const loud = Math.max(.012, this.coupling * peak * duckOver + margin);
    const prior = this.heard.at(-1)?.energy ?? 0;
    // Ignore a stale meter reading. Make room on the rise into a loud
    // vowel even if averaging still hides it behind the reply.
    const vowel = prior > .0025 && prior !== mic * mic && mic * mic > loud
      && ((prior > loud && prior < mic * mic) || mic > .17);
    const over = this.mic > this.coupling * reply * duckOver + margin;
    if (!this.soft) {
      if (over || vowel) {
        this.overSince ||= now;
        // The smoothed mic can still be high after a cough has ended.
        if ((now - this.overSince >= duckAfter && mic * mic > peak * this.coupling + margin) || vowel) { this.soft = true; this.softSince = this.lastOver = this.extraAt = now; }
      } else {
        this.overSince = 0;
        // Up quickly to the loudest the echo gets, down slowly. Not up at
        // once: a voice that begins while the reply is loud shows as a
        // share that climbs over a few looks, and following it at once
        // took the voice for the echo (the reply was then never lowered).
        this.coupling += ratio > this.coupling ? Math.min(ratio - this.coupling, this.coupling * duckRise + duckFloor) : (ratio - this.coupling) * .01;
      }
    }
    const peakEcho = this.coupling * peak;
    this.sustained = this.look(mic * mic, peakEcho * duckOver + duckMargin, frame, now) && this.soft;
    // Both peaks can be the speaker. A strong second syllable beyond
    // even its loudest recent echo needn't wait for the smoothed level.
    const strong = Math.max(.0196, peakEcho * (1 + duckRise), this.coupling * reply * duckOver);
    const first = this.heard.findIndex(x => x.energy > .0225);
    const pair = mic * mic > strong && prior > strong && first >= 0 && now - this.heard[first].at >= 400
      && this.heard.slice(first + 1, -2).some(x => x.energy < .0025);
    // The old peak can be a fading echo just before a cough. Don't let
    // that cough hold on its first two loud frames.
    if ((this.soft || pair) && this.syllables(now, mic * mic) && mic * mic > peakEcho + duckMargin) {
      if (!this.soft) { this.soft = true; this.softSince = now; }
      this.lastOver = this.extraAt = now;
      this.talking = now - this.softSince >= duckAfter && (this.sustained || (pair && this.runOver >= duckAfter));
    }
    if (this.soft && (now - this.lastOver >= duckBack || now - this.softSince >= duckLongest)) {
      this.soft = false; this.overSince = 0; this.endRun();
    }
    return this.soft;
  }
}
// A stretch of extra sound ends after this long without any: longer than
// the closure inside a word (recorded: 0.4 s of near silence in the middle
// of "actually"), shorter than the pause between two remarks. The reply may
// pause when the stretch has gone on for `talkAfter` (of which at most
// `runBack` hidden under the reply), half of what showed with extra sound
// (two coughs in a row are less), the latest within `talkStill`.
const runGap = 450, runBack = 320, talkAfter = 640, talkStill = 60, talkShare = .5;
// Energies (squares of the sounds). Below the floor the reply is not
// sounding. The microphone must carry twice the energy the echo explains,
// plus a margin (a voice at arm's length), for a fifth of a second.
const duckFloor = 1e-5, duckOver = 2, duckMargin = 2e-4, duckAfter = 200, duckSettle = 400, learnEcho = 1000, duckRise = .1;
/** Only another syllable can extend a dip. */
export const duckBack = 440, duckLongest = 5000;
/** Leave headroom to hear someone over the loudspeaker, even during a vowel. */
export const duckLevel = .12;

/** How many new words must be left over beside the reply's echo before they
 * count as a person's: four while they are still coming, two in a
 * finished phrase (a recognizer next to a loudspeaker gets a word or two of
 * the reply wrong all the time). */
export function wordsNeeded(final: boolean): number { return final ? 2 : 4; }
/** Where in a phrase heard over the reply a person's words can be, by what
 * the microphone carried while the phrase was said:
 * - more than the reply's echo explains while the reply sounded: anywhere;
 * - only a voice while nothing sounded (a remark just before the reply
 *   began or right after it ended): outside the reply's own words, not
 *   among them;
 * - nothing but the echo: nowhere. Every word then is the reply misheard,
 *   however many (under a room's noise a recognizer made "and fleet and
 *   or" and "and leads and or that" of "it completes an orbit", and on a
 *   busy computer "the been keeping" of "the moon keeps": the reply was
 *   held, and once the five wrong words were sent as a message).
 * - a device recognizer can give words but no comparable levels. Such a
 *   guess needs corroboration from the recognizer, not invented sound. */
export type Beside = "anywhere" | "outside" | "nowhere" | "unmeasured";
/** How long before words arrive their sound may have been heard: the
 * recognizer's lag and the second or so the words themselves take. */
export const wordsSpan = 4500;
/** Sound alone can buy this much time for words to form. */
export const pauseLongest = 920;

/** How many of the words are new: no filler, and not one the reply said. */
export function freshWords(text: string, said: string): number {
  const own = tokens(said);
  return tokens(text).filter(w => !filler(w) && !own.some(s => near(w, s))).length;
}
/** The person's part of words heard while the reply may be echoing from a
 * loudspeaker, or "" when they are all the reply's own. A few words left
 * over in what is mostly the reply are the reply misheard (a recognizer
 * next to a loudspeaker and a noise made "and are better" of "an orbit
 * around", and took it back a moment later): while the words are still
 * coming, `need` new ones are asked for; a finished phrase needs fewer
 * (see `wordsNeeded`). */
export function personWords(text: string, said: string, need = 4, where: Beside = "anywhere"): string {
  if (where === "nowhere") return "";
  if (!said) return text;
  const rest = stripEcho(text, said, where === "outside");
  if (!/[\p{L}\p{N}]/u.test(rest)) return "";
  const mixed = rest !== text.trim().replace(/\s+/g, " ");
  const fresh = freshWords(rest, said);
  if ((mixed || where === "outside" || echo(text, said)) && fresh < need) return "";
  // One new word beside one of the reply's own ("the men" where the reply
  // said "the moon") is the reply misheard, until more words say otherwise.
  const own = tokens(said);
  if (fresh < 2 && tokens(rest).some(w => own.some(s => near(w, s)))) return "";
  return rest;
}

/** The final hearing can correct any or all of a live guess. The sound
 * belongs to the phrase, not to that guess. */
export function confirmedWords(text: string, said: string, where: Beside) {
  const mine = personWords(text, said, wordsNeeded(true), where);
  return freshWords(mine, said) >= 2 && !echo(mine, said) ? mine : "";
}

/** Browser speech recognition, unlike Android, has no microphone meter.
 * Keep requiring corroboration there. */
export function browserWords(text: string, said: string, live: string, confidence?: number) {
  const mine = personWords(text, said, 3, "unmeasured");
  if (!mostlyNew(mine, said) || echo(mine, said)) return "";
  const heard = tokens(live), final = tokens(mine);
  if (confidence === undefined && final.filter(w => !filler(w)).length < 4) return "";
  if (freshWords(mine, said) < 2 || freshWords(live, said) < 2) return "";
  return heard.every((word, i) => word === final[i]) ? mine : "";
}

/** Decides when words heard over the reply are the person talking, rather
 * than the reply's own echo, a cough or a filler. Sound level alone never
 * counts: a loudspeaker, a cough or a room can all be loud. Two new words
 * confirm at once; one new word once it has held for 250 ms. After a false
 * alarm in the same reply (`strict`), three new words or a final are needed. */
export class Overlap {
  private word = "";
  private since = 0;
  private strict = false;
  reset(strict = false) { this.word = ""; this.since = 0; this.strict = strict; }
  /** The pending word turned out to be nothing (a later hearing corrected
   * it into the reply's own words): it must not confirm on its own. */
  forget() { this.word = ""; this.since = 0; }
  /** `said` is what the speaker played recently, or "" when nothing did.
   * `careful`: the words were left over beside the reply's echo, and `need`
   * new ones are asked for (see `wordsNeeded`). */
  hear(text: string, said: string, now: number, final = false, careful = false, need = 4): "none" | "echo" | "maybe" | "talk" {
    const heard = tokens(text);
    if (!heard.length) { this.word = ""; return "none"; }
    // Words left over next to the reply's echo are often the echo misheard:
    // they need four new words (three after a false alarm without echo).
    const strict = this.strict || careful;
    if (said && echo(text, said)) { this.word = ""; return "echo"; }
    if (final) { this.word = ""; return mostlyNew(text, said) ? "talk" : "none"; }
    const own = said ? tokens(said) : [];
    const real = heard.filter(w => !filler(w)), fresh = real.filter(w => !own.some(s => near(w, s)));
    if (!fresh.length || fresh.length * 2 < real.length) { this.word = ""; return "none"; }
    if (fresh.length >= (careful ? need : strict ? 3 : 2)) return "talk";
    if (strict) { this.word = ""; return "maybe"; }
    const key = fresh.join(" ");
    if (key !== this.word) { this.word = key; this.since = now; }
    return this.due(now) ? "talk" : "maybe";
  }
  due(now: number) { return !this.strict && !!this.word && now - this.since >= 250; }
}

export interface DeviceVoice { name: string; voiceURI?: string; lang: string; localService: boolean; default?: boolean }
// Formant and diphone engines (and their voice names) that sound robotic.
const robotic = /(?:^|[^a-z])(?:e-?speak(?:-?ng)?|flite|festival|mbrola|pico(?:tts)?|svox|speech-?dispatcher|spd|cmu_\w+|kal(?:16)?|awb|rms|slt|bdl|jmk|ksp|clb)(?![a-z])/i;
// Voices made to sound like a person.
const natural = /(?:^|[^a-z])(?:natural|neural|enhanced|premium|piper|kokoro|mimic ?3)(?![a-z])/i;
/** 0 robotic, 1 unknown, 2 clearly natural; by engine and voice name. */
export function voiceQuality(v: { name: string; voiceURI?: string }): 0 | 1 | 2 {
  const id = `${v.name} ${v.voiceURI ?? ""}`;
  return robotic.test(id) ? 0 : natural.test(id) ? 2 : 1;
}
/** The best offline voice for a language: natural first, then the exact
 * locale, then the system default. */
export function pickVoice<T extends DeviceVoice>(voices: readonly T[], language: string): T | undefined {
  const want = language.toLowerCase().replace(/_/g, "-"), base = want.split("-")[0];
  const lang = (v: T) => v.lang.toLowerCase().replace(/_/g, "-");
  return voices.filter(v => v.localService && lang(v).split("-")[0] === base)
    .map((v, i) => ({ v, i, score: voiceQuality(v) * 4 + (lang(v) === want ? 2 : 0) + (v.default ? 1 : 0) }))
    .sort((a, b) => b.score - a.score || a.i - b.i)[0]?.v;
}
/** Whether this device's own recognizer listens; otherwise the server (or
 * the chosen service) does. "On this device" and "On my server" are always
 * as chosen. Automatic prefers the device, with one exception: dictation in
 * the Android app goes to the person's own server when that can show live
 * words and give its careful final hearing for the language (`server`) and
 * the connection is up. The server hears far more accurately there (word
 * error 2 to 17 % against the phone's 11 to 36 %), and dictated words are
 * read, not answered. A conversation keeps the phone's recognizer: it
 * reacts faster when the person talks over the reply. */
export function listensOnDevice(engine: string, device: boolean, at: { android: boolean; conversation: boolean; server: boolean; connected: boolean }): boolean {
  if (engine === "device") return device;
  if (engine !== "auto" || !device) return false;
  return !(at.android && !at.conversation && at.server && at.connected);
}
/** Whether the server shows live words for this language (and with them
 * gives its careful final hearing). Not while it keeps recordings: live
 * words are never kept. */
export function streamsWords(cfg: { engine: string; keep_audio?: boolean; server?: { stream?: boolean; stream_languages?: string[] } } | undefined, language: string): boolean {
  const server = cfg && ["auto", "server"].includes(cfg.engine) ? cfg.server : undefined;
  return !!server?.stream && !cfg?.keep_audio && (server.stream_languages ?? ["en"]).includes(language.trim().toLowerCase().split("-")[0]);
}
/** Android's code for a recognizer that lacks the language (12 not
 * supported, 13 not downloaded), from the app's own message. */
export function lacksLanguage(error: unknown): boolean {
  const code = /On-device recognition stopped \((\d+)\)/.exec(error instanceof Error ? error.message : String(error))?.[1];
  return code === "12" || code === "13";
}
/** Whether the server has, or is getting, a voice of its own (one that is
 * ready without a voice has none made for its computer: a Mac). */
export function serverMaySpeak(server?: { speak: boolean; state: string; preparation?: string }): boolean {
  if (!server) return false;
  return server.speak || (!["unsupported", "failed", "ready"].includes(server.state) && !["unsupported", "failed", "off"].includes(server.preparation ?? ""));
}
/** Automatic speaks on this device only with a clearly natural voice, or
 * when the server has no voice at all. "On this device" always does. */
export function deviceSpeaks(engine: string, local: { speak: boolean; natural?: boolean }, server: boolean): boolean {
  if (!local.speak) return false;
  return engine === "device" || !!local.natural || !server;
}
