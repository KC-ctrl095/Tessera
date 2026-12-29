// The ways a word is written: "Kürbis" is also found as "kuerbis" and as "kurbis", "Straße" as "strasse". What was said is looked
// for on the server, which does the same (store/search.rs `spelled`).
const GERMAN: Record<string, string> = { ä: "ae", ö: "oe", ü: "ue", ß: "ss" };
const SHORT = Object.fromEntries(Object.entries(GERMAN).map(([short, long]) => [long, short]));

/** Every letter that has accents, with all of them, by the plain one. */
let accents: Map<string, string> | undefined;
function withAccents(letter: string): string {
  if (!accents) {
    accents = new Map();
    // (Latin, Greek and Cyrillic.)
    for (const [from, to] of [[0xc0, 0x52f], [0x1e00, 0x1fff]]) for (let i = from; i <= to; i++) {
      const c = String.fromCharCode(i), plain = c.normalize("NFD")[0].toLowerCase();
      if (plain !== c.toLowerCase()) accents.set(plain, (accents.get(plain) ?? "") + c);
    }
  }
  const all = accents.get(letter);
  return all ? `[${letter}${all}]\\p{M}*` : literal(letter);
}

/** A pattern for these very letters. */
export const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** A pattern (flags `iu`) that finds `word` however it is written. `loose`: also without the accents that were typed. (Something long was pasted, not spelled.) */
export function spelled(word: string, loose = false): string {
  return word.length > 64 ? literal(word) : word.normalize("NFC").toLowerCase().replace(/[aou]e|ss|[^]/gu, (c) => {
    const long = GERMAN[c], short = SHORT[c];
    if (short) return `(?:${c}|${short}|${c[0]}\u0308)`;
    const whole = c.normalize("NFD"), plain = whole.replace(/[\u0300-\u036f]+/g, "");
    const letter = plain === whole ? withAccents(c) : loose ? withAccents(plain) : c;
    return long ? `(?:${long}|${letter}|${long[0]}\u0308)` : letter;
  });
}
