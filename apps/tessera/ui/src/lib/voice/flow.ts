// Pure parts of the conversation, also exercised without a microphone.
export type Phase = "idle" | "starting" | "listening" | "sending" | "waiting" | "speaking";
export interface View { phase: Phase; conversation: boolean; level: number; note: string }
export const idle = (): View => ({ phase: "idle", conversation: false, level: 0, note: "" });

export function compose(prefix: string, text: string, suffix: string): string {
  return `${prefix}${prefix && text && !/\s$/.test(prefix) ? " " : ""}${text}${text && suffix && !/^\s/.test(suffix) ? " " : ""}${suffix}`;
}

export class Pauses {
  private began = 0;
  private last = 0;
  private first = 0;
  private voiced = 0;
  private previous = 0;
  private priorPause = false;
  reset() { this.began = this.last = this.first = this.voiced = this.previous = 0; this.priorPause = false; }
  tick(level: number, now: number, playing = false): { interrupt: boolean; finish: boolean; discard: boolean } {
    const frame = this.previous ? Math.min(80, now - this.previous) : 80;
    this.previous = now;
    if (level > (playing ? 0.18 : 0.12)) {
      if (!this.began) this.began = now;
      if (!this.first) this.first = now;
      if (this.last && now - this.last >= 360) this.priorPause = true;
      this.last = now;
      this.voiced += frame;
    } else this.began = 0;
    const gap = now - this.last;
    // Give hesitant speech more room. A short, steady utterance can end
    // sooner. There is no reliable punctuation signal on a slow recognizer.
    const pause = this.priorPause || this.voiced < 440 ? 1000 : 560;
    return {
      interrupt: !!this.began && now - this.began >= 320,
      finish: this.voiced >= 240 && (gap >= pause || now - this.first >= 115000),
      discard: this.voiced > 0 && this.voiced < 240 && gap >= 440,
    };
  }
  get heard() { return this.voiced > 0; }
  get hasSpeech() { return this.voiced >= 240; }
  get speechAt() { return this.first; }
}

/** Only complete sentences during a stream, bounded chunks for long prose. */
export function sentence(text: string, final: boolean): { text: string; used: number } | null {
  // Hold structured blocks until their boundary so punctuation inside a
  // streamed code block, link or address never becomes a sentence.
  const fence = /^\s*(`{3,}|~{3,})[^\n]*\n/.exec(text);
  if (fence) {
    const closing = new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}[ \\t]*(?:\\r?\\n|$)`, 'm').exec(text.slice(fence[0].length));
    if (!closing && !final) return null;
    const used = closing ? fence[0].length + closing.index + closing[0].length : text.length;
    return { text: 'The code is in the chat.', used };
  }
  if (/^\s*(`{3,}|~{3,})/.test(text)) return final ? { text: 'The code is in the chat.', used: text.length } : null;
  if (/^\s*\|/.test(text)) {
    const rows = /^(?:[ \t]*\|[^\n]*\n)+/.exec(text.trimStart());
    const used = rows ? text.length - text.trimStart().length + rows[0].length : 0;
    if (used && text.slice(used).trimStart() && !text.slice(used).trimStart().startsWith('|')) return { text: 'The table is in the chat.', used };
    return final ? { text: 'The table is in the chat.', used: text.length } : null;
  }
  const rest = text.replace(/`[^`\n]*`|\[[^\]\n]*\]\([^\n)]*\)|https?:\/\/[^\s<>]+/gi, (s) => s.replace(/[.!?]/g, (c, i) => i === s.length - 1 && s.startsWith('http') ? c : ' '));
  const block = /\n[ \t]*(?=`{3,}|~{3,}|\|)/.exec(rest);
  const match = /[.!?](?:["')\]]*)(?:\s|$)|\n\n/.exec(rest);
  let used = match ? match.index + match[0].length : final ? text.length : 0;
  if (block && (!used || block.index < used)) used = block.index + 1;
  if ((!used || used > 600) && text.length > 600) used = text.lastIndexOf(' ', 600) > 100 ? text.lastIndexOf(' ', 600) + 1 : 600;
  return used ? { text: text.slice(0, used), used } : null;
}

function site(link: string): string {
  try {
    const host = new URL(link).hostname.replace(/^www\./i, '');
    return /^(?:[\d.]+|\[.*\])$/.test(host) ? 'a link' : host || 'a link';
  } catch { return 'a link'; }
}

export function spoken(text: string): string {
  return text.replace(/(`{3,}|~{3,})[\s\S]*?(?:\1|$)/g, ' The code is in the chat. ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' An image is in the chat. ')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/gi, (_, _label, link) => site(link))
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/[^\s<>]+/gi, s => site(s.replace(/[.,!?;:)]+$/, '')) + (s.match(/[.,!?;:)]+$/)?.[0] ?? ''))
    .replace(/`[^`\n]+`/g, 'the text in the chat')
    .replace(/^\s*(?:[-+*]|\d+[.)])\s+/gm, '')
    .replace(/[*_`#>|]/g, '').replace(/\s+/g, ' ').trim();
}

/** Ignore the recognizer repeating words currently coming out of the speaker. */
export function echo(words: string, answer: string): boolean {
  const clean = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, " ").replace(/\s+/g, " ").trim();
  const w = clean(words), a = clean(answer);
  return w.length >= 2 && (w === a || (w.length >= 8 && (` ${a} `).includes(` ${w} `)));
}
