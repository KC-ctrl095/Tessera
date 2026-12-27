// What changed between two versions of a note, as somebody reads it: line by line, those of the first as a whole and then
// those of the second. Only in a line that stayed mostly the same the words are marked that changed. (Word by word through
// lines of their own weaves two sentences into one that nobody wrote.)
import { diffTokens, lines, words, type Run } from "../../lib/textDiff";

const SAYS = /[\p{L}\p{N}]/u;
/** How far down the other side the same line is looked for. */
const NEAR = 8;

/** What was kept, and where something changed what stood there and what stands there now. Two places with nothing but spaces, signs or empty lines between them are one. */
function places(runs: Run[]) {
  const out: (string | { was: string; now: string })[] = [];
  let at: { was: string; now: string } | undefined;
  runs.forEach((r, i) => {
    if (r.op) {
      if (!at) out.push((at = { was: "", now: "" }));
      at[r.op < 0 ? "was" : "now"] += r.text;
    } else if (at?.was && at.now && i < runs.length - 1 && !SAYS.test(r.text)) {
      at.was += r.text;
      at.now += r.text;
    } else {
      out.push(r.text);
      at = undefined;
    }
  });
  return out;
}

/** Two forms of one line, by what changed in it. Nothing if they are rather two lines. */
function oneLine(a: string, b: string) {
  const all = places(diffTokens(words(a), words(b), 60)), changed = all.filter((p) => typeof p !== "string");
  const kept = all.filter((p) => typeof p === "string").join(""), size = (s: string) => s.replace(/\s/g, "").length;
  const [was, now] = (["was", "now"] as const).map((k) => size(changed.map((p) => p[k]).join("")));
  // Mostly the same, or only longer or shorter in one place.
  return SAYS.test(kept) && (size(kept) >= 2 * Math.max(was, now) || (changed.length === 1 && !(was && now))) ? all : undefined;
}

export function changes(before: string, after: string): Run[] {
  const out: Run[] = [];
  const put = (op: Run["op"], text: string) => {
    const last = out[out.length - 1];
    if (last?.op === op) last.text += text;
    else if (text) out.push({ op, text });
  };
  // (That one of them ends without a line break is no change of its last line.)
  const [x, y] = [before, after].map((s) => lines(s && !s.endsWith("\n") ? s + "\n" : s));
  for (const p of places(diffTokens(x, y))) {
    if (typeof p === "string") {
      put(0, p);
      continue;
    }
    const a = lines(p.was), b = lines(p.now), small = p.was.length + p.now.length < 40_000;
    let from = 0, to = 0;
    const whole = (n: number, m: number) => {
      put(-1, a.slice(from, n).join(""));
      put(1, b.slice(to, m).join(""));
      [from, to] = [n, m];
    };
    for (let n = 0; small && n < a.length; n++) {
      for (let m = to; m < Math.min(b.length, to + NEAR); m++) {
        const line = oneLine(a[n].slice(0, -1), b[m].slice(0, -1));
        if (!line) continue;
        whole(n, m);
        for (const w of line) typeof w === "string" ? put(0, w) : (put(-1, w.was), put(1, w.now));
        put(0, "\n");
        [from, to] = [n + 1, m + 1];
        break;
      }
    }
    whole(a.length, b.length);
  }
  return out;
}
