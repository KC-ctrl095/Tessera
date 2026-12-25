// What every search shares: how well a name fits what was typed, and what stands in the notes.
import type { NoteHit } from "../proto/NoteHit";
import { call } from "./store";

const plain = (s: string) => s.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase().replace(/ß/g, "ss");
/** The same with ä, ö and ü as ae, oe and ue. */
const long = (s: string) => plain(s.normalize("NFC").replace(/[äöü]/gi, "$&e"));

function rank(n: string, q: string): number {
  const words = q.split(/\s+/);
  if (n.startsWith(q)) return 3;
  if (!words.every((w) => n.includes(w))) return 0;
  return words.every((w) => n.split(/[^\p{L}\p{N}]+/u).some((x) => x.startsWith(w))) ? 2 : 1;
}

/** How well a name fits what was typed: it begins with it (3), its words do (2), it holds them (1), or not at all. */
export function nameRank(name: string, query: string): number {
  const q = query.trim(), fits = rank(plain(name), plain(q));
  return fits < 3 && /[äöü]|[aou]e/i.test(q.normalize("NFC")) ? Math.max(fits, rank(long(name), long(q))) : fits;
}

/** The notes whose text holds all the words. Servers before 0.3.0 don't look there: none. */
export const searchNotes = (query: string) => call<NoteHit[]>({ method: "search_notes", params: { query } }).catch(() => []);
