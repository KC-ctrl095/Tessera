// A password or key that was taken out of a message, and the mark that stands there instead: "Router password,
// saved". The server keeps `$NAME` in the words, and says in a notice what that is and where it went
// (engine/security.rs `listed_notice`, `ASK_PREFIX`), read here.
import type { Entry } from "../proto/Entry";
import type { QueuedMessage } from "../proto/QueuedMessage";
import type { SecretKind } from "../proto/SecretKind";
import { typedText } from "./images";

export interface SavedSecrets {
  /** "saved": moved to Passwords & keys now; "known": it was stored already; "kept": this chat
   * keeps it (not in Passwords & keys); "ask": this chat keeps it until the user answers. */
  how: "saved" | "known" | "kept" | "ask";
  /** Stored names, e.g. GITHUB (a login) or OPENAI_API_KEY. */
  names: string[];
  /** What each is ("OpenAI API key"); empty when only its kind is known. */
  whats: string[];
  /** The same for a single one. */
  what: string;
  kind: SecretKind;
  /** The variables the chat and the agent use instead, without `$`. */
  vars: string[];
  /** The agent saved it from earlier messages (rather than as it arrived). */
  byAgent: boolean;
}

// Older servers (and chats saved by them) said "Secrets & logins".
const SAVED = ["Saved to Passwords & keys: ", "Saved to Secrets & logins: "];
const KEPT = "Kept for this chat only: ";
const ASK = "Save to Passwords & keys? ";
const VAR = /\$([A-Z_][A-Z0-9_]*)/g;
const KINDS: Record<string, SecretKind> = { token: "token", login: "login", custom: "custom" };
const vars = (text: string) => [...text.matchAll(VAR)].map((m) => m[1]);
const secrets = (how: SavedSecrets["how"], items: [name: string, what: string][], vars: string[], byAgent = false): SavedSecrets => {
  const whats = items.map(([, what]) => (KINDS[what] ? "" : what));
  const one = items.length === 1;
  return { how, names: items.map(([name]) => name), whats, what: one ? whats[0] : "", kind: (one && KINDS[items[0][1]]) || "token", vars, byAgent };
};

/**
 * "Saved to Passwords & keys: NAME (what), …. It was taken out of your
 * message; the agent uses it as $VAR, … without seeing the value." (or "Kept
 * for this chat only: …"), "Save to Passwords & keys? NAME (what) was taken
 * out of your message and is kept for this chat only until you decide; …" or
 * "Your message held the stored secret $VAR (what); …" → what to show; null
 * for any other notice.
 */
export function savedSecrets(entry: { level: string; text: string }): SavedSecrets | null {
  if (entry.level !== "info") return null;
  const t = entry.text;
  const prefix = SAVED.find((p) => t.startsWith(p)) ?? (t.startsWith(KEPT) ? KEPT : null);
  if (prefix) {
    const body = t.slice(prefix.length);
    const cut = body.search(/\. (?:It was|They were) taken out of /);
    if (cut < 0) return null;
    const items = [...body.slice(0, cut).matchAll(/([A-Z_][A-Z0-9_]*) \(([^)]*)\)/g)].map((m): [string, string] => [m[1], m[2]]);
    return items.length ? secrets(prefix === KEPT ? "kept" : "saved", items, vars(body.slice(cut)), /taken out of the conversation/.test(body)) : null;
  }
  if (t.startsWith(ASK)) {
    const m = /^([A-Z_][A-Z0-9_]*) \(([^)]*)\) was taken out of your message[^;]*; the agent uses it as (.+) without seeing the value\.$/.exec(t.slice(ASK.length));
    return m && secrets("ask", [[m[1], m[2]]], vars(m[3]));
  }
  const known = /^Your message held the stored secrets? (.+?); the agent got the name instead\.?$/.exec(t);
  const items = known?.[1].split(/, (?=\$[A-Z_])/).flatMap((s): [string, string][] => {
    const m = /^\$([A-Z_][A-Z0-9_]*)(?: \((.+)\))?$/.exec(s);
    return m ? [[m[1], m[2] ?? ""]] : [];
  });
  return items?.length ? secrets("known", items, items.map(([name]) => name)) : null;
}

/** The environment variables a secret gives a command. */
export const secretVars = (name: string, kind: SecretKind, fields: readonly string[]): string[] =>
  kind === "token" ? [name] : fields.map((f) => (f === "totp" ? `${name}_OTP` : `${name}_${f.toUpperCase()}`));

/** What stands in a message where a password was. */
export interface Mark {
  /** "Router password" */
  what: string;
  /** Where it is now: in Passwords & keys, only with this chat (also until the user answered the question about
   * it), or nowhere. Undefined: the server has not looked at the message yet. */
  how?: "saved" | "kept" | "ask" | "removed" | "gone" | "out";
  /** What the end of the mark will most likely say, before that is known. */
  soon?: Mark["how"];
  /** Its name in Passwords & keys, and the agent's name for it. */
  name?: string;
  var?: string;
  /** When the notice came that told of it: `how` was then, and what it is now lib/saved.ts knows. */
  at?: number;
  /** It stands in a message of the person's: the notice about it has nothing to add. */
  said?: boolean;
}
export type Words = (string | Mark)[];

/** The end of a mark. While the question about it is open that says the rest. */
export const END: Record<NonNullable<Mark["how"]>, string> = {
  saved: ", saved", kept: ", only in this chat", ask: "", removed: ", removed", gone: ", deleted", out: ", left out",
};

/** "one-time code" → "One-time code"; a name spelled its own way (npm, xAI) stays that. */
export const label = (what: string) => what.replace(/^(?!npm\b)[a-z][a-z-]*(?![\w])/, (w) => w[0].toUpperCase() + w.slice(1));
/** `OPENAI_API_KEY` → "Openai API key", where nobody said what it is. */
const named = (name: string) => label(name.toLowerCase().replaceAll("_", " ").replace(/\b(api|ssh|nas|pin|id|url|otp)\b/g, (w) => w.toUpperCase()));

/** "Forgot NAME (what): …": it was kept for this chat, and the user deleted it. */
const GONE = /^Forgot ([A-Z_][A-Z0-9_]*) \(([^)]*)\): /;

/** Every name a chat told of since the app started (after the chat's ID and a space: only that chat has it). A message that is changed and
 * sent again has only the name left in it. */
export const known = new Map<string, Mark>();

/** Each entry is read once: the chat is gone through again with every one that comes, and one that is rewritten is a new object. */
const once = <T>(read: (e: Entry) => T) => {
  const had = new WeakMap<Entry, { is: T }>();
  return (e: Entry): T => {
    let it = had.get(e);
    if (!it) had.set(e, it = { is: read(e) });
    return it.is;
  };
};
const told = once((e) => (e.kind === "notice" ? savedSecrets(e) : null));
const typed = once((e) => (e.kind === "user" && !e.author ? vars(typedText(e.content)) : []));

/** What stands for each name in the chat's messages, by that name. (`entries`: not through the store, which would watch each of them.) */
export function marksOf(entries: readonly Entry[], queued: readonly QueuedMessage[], chat = ""): Map<string, Mark> {
  const marks = new Map<string, Mark>();
  for (const e of entries) {
    if (e.kind !== "notice") continue;
    const s = told(e);
    s?.vars.forEach((v, i) => {
      const old = marks.get(v), again = s.how === "known";
      // Said again later: where it is was told the first time.
      if (again && old && old.how !== "gone") return;
      const what = s.whats[s.names.length === s.vars.length ? i : -1];
      const mark: Mark = { what: (what && label(what)) || old?.what || named(v), how: again ? "saved" : s.how as Mark["how"], name: s.names[i] ?? s.names[0], var: v, at: e.ts };
      marks.set(v, mark);
      known.set(mark.how === "saved" ? v : `${chat} ${v}`, mark);
    });
    const gone = !s && e.level === "info" && GONE.exec(e.text);
    if (gone) for (const v of [gone[1], `${gone[1]}_PASSWORD`]) { marks.set(v, { what: label(gone[2]), how: "gone" }); known.delete(`${chat} ${v}`); }
  }
  if (marks.size) {
    const say = (names: string[]) => { for (const v of names) { const m = marks.get(v); if (m) m.said = true; } };
    for (const e of entries) if (e.kind === "user") say(typed(e));
    for (const q of queued) say(vars(q.text));
  }
  return marks;
}

/** The same for a chat on screen. An entry that arrives is read, not the whole chat again: that is gone through once more
 * when an older one was changed or came to it (`version`, the chat's `entriesVersion`). */
export function marksReader() {
  let telling: Entry[] = [], read = 0, of = "";
  return (entries: readonly Entry[], version: number, queued: readonly QueuedMessage[], chat: string): Map<string, Mark> => {
    const now = `${chat} ${version}`;
    if (now !== of || entries.length < read) [telling, read, of] = [[], 0, now];
    for (; read < entries.length; read++) {
      const e = entries[read];
      if (e.kind === "notice" ? told(e) || GONE.test(e.text) : e.kind === "user" && typed(e).length) telling.push(e);
    }
    return marksOf(telling, queued, chat);
  };
}

/** A notice that says only what the marks in the chat say. The question whether to save one is more, and so is what the agent saved. */
export function saidByMarks(entry: { level: string; text: string }, mark: (name: string) => Mark | undefined): boolean {
  const s = savedSecrets(entry), gone = s ? null : GONE.exec(entry.text);
  if (gone) return [gone[1], `${gone[1]}_PASSWORD`].some((v) => mark(v)?.said);
  return !!s && s.how !== "ask" && !s.byAgent && s.vars.every((v) => mark(v)?.said);
}

export const sameMarks = (a: Map<string, Mark>, b: Map<string, Mark>) =>
  a.size === b.size && [...a].every(([v, m]) => { const n = b.get(v); return n && n.what === m.what && n.how === m.how && n.at === m.at && n.said === m.said; });

/** Which of the marks in `words`, a message as it was drawn before it left, `$name` stands for in the text the server made of it. */
export function markFor(words: Words, text: string, name: string): Mark | undefined {
  const shape = words.map((w) => typeof w === "string" ? w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : "(\\$[A-Z_][A-Z0-9_]*|\\[[^\\]\\n]*\\])");
  const at = new RegExp(`^${shape.join("")}$`).exec(text)?.indexOf(`$${name}`, 1) ?? -1;
  return words.filter((w) => typeof w !== "string")[at - 1];
}

/** The person's words, with a mark for each name `mark` knows. */
export function inWords(text: string, mark?: (name: string) => Mark | undefined): Words {
  if (!mark || !/\$[A-Z_]|\[removed: |\[a stored secret\]/.test(text)) return [text];
  const out: Words = [];
  let at = 0;
  for (const m of text.matchAll(/\$([A-Z_][A-Z0-9_]*)|\[removed: ([^\]\n]+)\]|\[a stored secret\]/g)) {
    const here: Mark | undefined = m[1] ? mark(m[1]) : m[2] ? { what: label(m[2]), how: "removed" } : { what: "Saved password", how: "out" };
    if (!here) continue;
    if (m.index > at) out.push(text.slice(at, m.index));
    out.push(here);
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}
