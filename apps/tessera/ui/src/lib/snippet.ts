// Search hits and previews are one line of plain text: markdown marks are dropped and the matching
// words are picked out. The server marks a hit with «…» (FTS5); without marks the query's words are used.
import { spelled } from "./spelled";

/** The line under a table's headings: `|---|:-:|`, also cut short or in the middle of a text. */
const RULER = /\|(?:\s*(?::-+:?|-+:|--+)\s*\|)+(?:\s*:?-+:?(?=\s|…|$))?/g;

/**
 * Markdown as plain words, for every preview: the overview, the bell, search and lists (most use
 * `<Snippet>`). The server writes previews this way itself (`plain_preview`); older ones, and pieces
 * a search cut out, come with their marks, often with the lines already put together.
 * Literal angle brackets stay: Solid renders every piece as text.
 */
export function plainMarkdown(s: string): string {
  const table = s.search(RULER) >= 0;
  return s
    // Drop fence lines (including their language), not the code or a hit inside it.
    .replace(/^[ \t]{0,3}(?:`{3,}|~{3,})[^\n]*$/gm, " ")
    .replace(RULER, "|")
    // A table's cells one after the other, also of a row cut in the middle. A `|` in a sentence or a command stays.
    .replace(table ? /^[^]*$/ : /^[ \t]*\|.*$|^.*\|.*\|[ \t]*$/gm, (rows) => rows.replace(/\s*\|(?:\s*\|)*\s*/g, ", ").replace(/^, |, $/g, ""))
    // Boxes to tick: their words, one after the other.
    .replace(/(^|\s+)(?:[-*+]\s+)?\[[ xX]\]\s+/g, (_, gap: string) => (gap ? ", " : ""))
    // A heading over a text is a sentence of its own.
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+([^\n]*[^\s.:;!?…])[ \t]*\n(?=\s*\S)/gm, "$1. ")
    // Headings that were lines of their own.
    .replace(/\s#{2,6}\s+(?=\S)/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, a: string, b?: string) => b ?? a)
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/(\*\*|__|~~)/g, "")
    // Emphasis marks at the edge of a word; snake_case_names keep theirs.
    .replace(/(^|[\s(])[*_]+(?=\S)/g, "$1")
    .replace(/(\S)[*_]+(?=$|[\s).,;:!?])/g, "$1")
    .replace(/`+/g, "")
    .replace(/\s+/g, " ")
    .replace(/([.,:;!?…]) ?, /g, "$1 ")
    .trim();
}

export interface Piece {
  text: string;
  hit: boolean;
}

/** What a hit or preview shows: its plain words in pieces, the matches marked. A name (`raw`) stays as it is, with its own quotes. */
export const pieces = (text: string, query?: string, raw?: boolean): Piece[] => (raw ? find(text, query) : highlight(plainMarkdown(text), query));

/** `text` cut into pieces, the matches marked: «…» from the server, else the words of `query`. */
export function highlight(text: string, query?: string): Piece[] {
  if (text.includes("«")) {
    const out: Piece[] = [];
    for (const [i, part] of text.split(/[«»]/).entries()) if (part) out.push({ text: part, hit: i % 2 === 1 });
    return out;
  }
  return find(text, query);
}

/** `text` in pieces, the words of `query` marked. */
function find(text: string, query = ""): Piece[] {
  const words = query.split(/\s+/).filter(Boolean).map((w) => spelled(w, true));
  if (!words.length) return [{ text, hit: false }];
  const re = new RegExp(`(${words.join("|")})`, "giu");
  // With a capture group the odd pieces are the matches (an empty piece still holds its place).
  return text
    .split(re)
    .map((t, i) => ({ text: t, hit: i % 2 === 1 }))
    .filter((p) => p.text);
}
