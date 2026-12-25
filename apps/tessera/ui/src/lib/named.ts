// Names in a message that stand for something: a file, a note, a chat picked with "@" while it was written
// (components/chat/ComposerAt.tsx). In the words there is only the name. After them comes a part of its own that says
// what each name is for, so that the agent can open it: `[Attached by name]`, then a line for each.
import type { ContentPart } from "../proto/ContentPart";

/** What a name stands for: "note nt_…", "chat ses_…", "file /home/me/garden/src/schedule.js", "whiteboard wb_…", "drawing in your answer above". */
export type Names = Record<string, string>;
/** A stretch of the text: only words, or a name and what it is for. */
export interface Piece { text: string; name?: string; to?: string }

const HEAD = "[Attached by name]\n";

/** How a note or a chat is called in a message: its title, a long one cut. */
export function brief(title: string): string {
  const t = title.replace(/\s+/g, " ").trim();
  return t.length > 40 ? `${t.slice(0, 39).trimEnd()}…` : t;
}

/** The text in pieces. A name counts after an "@" that begins a word, and only whole; of two that fit the longer one. */
export function piecesOf(text: string, names: Names): Piece[] {
  const out: Piece[] = [], known = Object.keys(names).sort((a, b) => b.length - a.length);
  let from = 0;
  for (let at = known.length ? text.indexOf("@") : -1; at >= 0; at = text.indexOf("@", at + 1)) {
    if (at < from || !/^$|[\s(]/.test(text.slice(at - 1, at) || "")) continue;
    const name = known.find((n) => text.startsWith(n, at + 1) && !/^[\p{L}\p{N}_]/u.test(text.slice(at + 1 + n.length)));
    if (!name) continue;
    if (at > from) out.push({ text: text.slice(from, at) });
    from = at + 1 + name.length;
    out.push({ text: text.slice(at, from), name, to: names[name] });
  }
  if (from < text.length) out.push({ text: text.slice(from) });
  return out;
}

/** The part that goes with a text, when names are in it. */
export function namesPart(text: string, names: Names): ContentPart | undefined {
  const lines = new Set(piecesOf(text, names).flatMap((p) => (p.to ? [`@${p.name}: ${p.to}`] : [])));
  return lines.size ? { type: "text", text: HEAD + [...lines].join("\n") } : undefined;
}

/** The names that came with a message. */
export function namesOf(content: readonly ContentPart[]): Names {
  const names: Names = {};
  for (const p of content) if (p.type === "text" && p.text.startsWith(HEAD)) {
    for (const line of p.text.slice(HEAD.length).split("\n")) {
      const m = /^@(.+): ((?:file|note|chat|whiteboard|drawing) .+)$/.exec(line);
      if (m) names[m[1]] = m[2];
    }
  }
  return names;
}
