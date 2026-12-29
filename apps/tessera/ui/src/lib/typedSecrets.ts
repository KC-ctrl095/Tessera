/** Passwords, PINs and codes in ordinary sentences, found the way the server
 *  finds them, so a message that is still on its way has a mark in their place
 *  from its first frame. `crates/core/src/tools/typed.rs` explains each step;
 *  the functions here have the same names. Both go by typed-secrets.json and
 *  are tested with the same sentences (tests/fixtures/typed-secrets.json):
 *  change them together. */
import rules from "./typed-secrets.json";

type Kind = "password" | "pin" | "code" | "key";

interface Word {
  start: number;
  end: number;
  at: number;
  word: string;
  low: string;
  sign: boolean;
  /** What ends after it: 1 a clause, 2 a sentence. */
  stop: number;
  line: number;
  code: boolean;
}

interface Value {
  start: number;
  end: number;
  value: string;
  quoted: boolean;
  next: number;
}

interface Key {
  kind: Kind;
  what: string;
  names: string[];
  from: number;
  to: number;
  postal: boolean;
  tied: boolean;
}

interface Hit {
  value: Value;
  kind: Kind;
  what: string;
  names: string[];
  user?: string;
  from: number;
}

/** What stands at `start`…`end` of a text, and what it is ("Router password"). */
export interface Typed {
  start: number;
  end: number;
  value: string;
  what: string;
  user?: string;
}

type List = keyof typeof rules.words;
type Shape = keyof typeof rules.shapes;

const lists = Object.fromEntries(
  Object.entries(rules.words).map(([k, v]) => [k, new Set(v.split(" "))]),
) as Record<List, Set<string>>;
const units = rules.words.unit.replaceAll(" ", "|");
/** What a space is, the server decides (a mark at the start of a pasted file is none there). */
const spaced = (shape: string) => shape.replaceAll("\\s", "\\p{White_Space}").replaceAll("\\S", "\\P{White_Space}");
const shapes = Object.fromEntries(
  Object.entries(rules.shapes).map(([k, v]) => [k, new RegExp(spaced(v.replace("UNIT", units)), "iu")]),
) as Record<Shape, RegExp>;

const is = (list: List, word: string) => lists[list].has(word);
const longest: Partial<Record<Shape, number>> = rules.longest;
const shaped = (shape: Shape, word: string) => shapes[shape].test(word) && [...word].length <= (longest[shape] ?? Infinity);

const OPEN = "\"'“”„«»‘’`*([{<";
const CLOSE = "\"'“”„«»‘’`*)]}>.,;!?…";
const SIGNS = [":", "=", "->", "=>", "→", "-", "–", "—", "/", "|"];
const dash = (sign: string) => sign === "-" || sign === "–" || sign === "—";
const bar = (sign: string) => sign === "/" || sign === "|";
const letter = (c: string) => /\p{Alphabetic}/u.test(c);
/** An address with a login in it, from its "://" on (looked for from the scheme on, a long word would be gone through once for each letter). */
const [SCHEME, LOGIN] = spaced(rules.shapes.url).split("://");

function trimStart(s: string, chars: string): string {
  let i = 0;
  while (i < s.length && chars.includes(s[i])) i++;
  return s.slice(i);
}

function trimEnd(s: string, chars: string): string {
  let i = s.length;
  while (i > 0 && chars.includes(s[i - 1])) i--;
  return s.slice(0, i);
}

function words(text: string): Word[] {
  const out: Word[] = [];
  let from = 0;
  let fenced = false;
  text.split("\n").forEach((row, line) => {
    const fence = /^\p{White_Space}*```/u.test(row);
    if (fence) fenced = !fenced;
    const code = fenced || fence || shaped("codeline", row);
    for (const run of row.matchAll(/\P{White_Space}+/gu)) {
      let start = from + run.index;
      const end = start + run[0].length;
      const m = shapes.lead.exec(run[0]);
      if (m) {
        const low = m[1].toLowerCase();
        const sign = m[0].length - m[2].length;
        if (m[0].length === run[0].length || tells(low)) {
          const at = start + m[0].indexOf(m[1]);
          out.push({ start, end: start + sign, at, word: m[1], low, sign: false, stop: 0, line, code });
          out.push(plain(text, start + sign, start + m[0].length, line, code));
          start += m[0].length;
        }
      }
      if (start < end) out.push(plain(text, start, end, line, code));
    }
    from += row.length + 1;
  });
  return out;
}

function plain(text: string, start: number, end: number, line: number, code: boolean): Word {
  const raw = text.slice(start, end);
  const sign = SIGNS.includes(raw);
  const rest = trimStart(raw, OPEN);
  const word = sign ? raw : trimEnd(rest, CLOSE);
  const at = sign ? start : end - rest.length;
  const tail = text.slice(at + word.length, end);
  const stop = /[.!?…]/.test(tail) ? 2 : /[,;)\]]/.test(tail) ? 1 : 0;
  return { start, end, at, word, low: word.toLowerCase(), sign, stop, line, code };
}

function kindOf(low: string): [Kind, string] | undefined {
  if (is("password", low)) return ["password", "password"];
  if (low === "puk") return ["pin", "PUK"];
  if (is("pin", low)) return ["pin", "PIN"];
  if (low === "passcode") return ["code", "passcode"];
  if (is("code", low)) return ["code", "code"];
  if (low === "key" || low === "schlüssel") return ["key", "key"];
  if (low === "token" || low === "secret") return ["key", low];
}

function keyword(word: string): [Kind, string, string[]] | undefined {
  const low = word.toLowerCase();
  const whole = kindOf(low);
  if (whole) return [...whole, []];
  const parts = word.split(/[-_]/).filter(Boolean);
  const last = parts.length > 1 && !word.startsWith("--") && kindOf(parts[parts.length - 1].toLowerCase());
  if (last) return [...last, parts.slice(0, -1)];
  if (low.length !== word.length) return;
  for (const end of ["passwort", "kennwort", "code"]) {
    const head = low.endsWith(end) ? low.slice(0, -end.length) : "";
    if (head && (end !== "code" || is("place", head))) return [...kindOf(end)!, [word.slice(0, head.length)]];
  }
}

const tells = (low: string) => low === "pass" || is("user", low) || is("login", low) || !!keyword(low);
const bare = (word: string) => word.replace(/(?:'s)+$/, "").replace(/(?:’s)+$/, "");
const mixed = (word: string) => letter(word) && /[0-9]/.test(word);
const length = (s: string) => [...s].length;

function names(w: Word): boolean {
  const word = bare(w.low);
  return !w.sign && !w.code && shaped("name", word)
    && !(["stop", "own", "be", "link", "still"] as const).some((l) => is(l, word))
    && !keyword(w.word)
    && !(length(word) >= 8 && mixed(w.word));
}

const account = (w: Word) => !w.sign && !is("mail", w.low) && (is("login", w.low) || is("user", w.low));

function named(ws: Word[], i: number): [string[], number] {
  const before = (j: number, ok: (w: Word) => boolean) => {
    const w = ws[j - 1];
    return !!w && w.stop === 0 && w.line === ws[i].line && ok(w);
  };
  let to = i;
  while (i - to < 4 && before(to, account)) to--;
  let from = to;
  while (before(from, names)) {
    from--;
    if (to - from > 3) {
      from = to - 1;
      break;
    }
  }
  let j = from;
  while (before(j, (w) => w.sign || is("be", w.low))) j--;
  if (from < to && before(j, (w) => is("user", w.low))) return [[], from];
  return [called(ws.slice(from, to)), from];
}

function called(ws: Word[]): string[] {
  const out = ws.map((w) => w.word);
  if (out.length) out[out.length - 1] = out[out.length - 1].replace(/'s$/, "").replace(/’s$/, "");
  return out;
}

interface Phrase {
  names: string[];
  user?: string;
  next: number;
}

function phrase(ws: Word[], i: number): Phrase | undefined {
  const link = ws[i];
  if (!link || link.sign || link.stop > 0 || !is("link", link.low)) return;
  const here = (j: number) => (ws[j]?.line === link.line && !ws[j].code ? ws[j] : undefined);
  let next = i + 1;
  for (let w = here(next); w && is("own", w.low) && w.stop === 0; w = here(next)) next++;
  const first = next;
  const out: string[] = [];
  let user: string | undefined;
  while (next - first < 4) {
    const w = here(next);
    if (!w) break;
    const site = host(w.low);
    if (site !== undefined) {
      if (site) out.push(site);
    } else if (names(w)) out.push(...called([w]));
    else if (w.low.includes("@") && !w.sign) user = w.word;
    else break;
    next++;
    if (w.stop > 0) break;
  }
  for (let w = here(next); ws[next - 1].stop === 0 && w && account(w); w = here(next)) next++;
  if (next > first) return { names: out, user, next };
}

/** `nas` of `https://nas.local/login`, "" for `192.168.1.1`, undefined for what is no address. */
function host(low: string): string | undefined {
  const site = low.split("://").pop()!.split(/[/:]/)[0];
  if (!shaped("host", site)) return;
  const parts = site.split(".");
  const main = parts[Math.max(0, parts.length - 2)];
  return /^[0-9]*$/.test(main) ? "" : main;
}

/** Where a value starts after "is now", ":" or "to", and whether it is certain to be one. */
function tie(ws: Word[], i: number, change: boolean): [number, boolean] {
  let at = i;
  let sure = false;
  let to = false;
  while (at < ws.length && at < i + 6) {
    const w = ws[at];
    const next = ws[at + 1]?.low ?? "";
    if ((w.sign && !dash(w.low) && !bar(w.low)) || (!w.sign && is("be", w.low))) sure = true;
    else if (!sure && !to && is("to", w.low) && (change || (at > i && is("still", ws[at - 1].low)))) to = true;
    else if (!(w.sign && dash(w.low) && at === i)
      && !(is("still", w.low) && (sure || (at === i && !is("to", w.low)) || is("be", next) || is("to", next)))) break;
    at++;
    if (w.stop > 0) break;
  }
  return [at, sure];
}

const CLOSING: Record<string, string> = {
  '"': '"', "'": "'", "`": "`", "“": "”“", "”": "”“", "„": "“”\"", "«": "»", "»": "«", "‘": "’‘", "’": "’‘",
};

function valueAt(text: string, ws: Word[], i: number): Value | undefined {
  const w = ws[i];
  if (!w || w.sign || w.code) return;
  // (A quoted value has at most 64 characters: what follows further on doesn't matter.)
  const row = [...text.slice(w.start, w.start + 160)].slice(0, 80).join("").split("\n", 1)[0];
  const bold = row.startsWith("**") ? 2 : 0;
  const inside = row.slice(bold);
  const marks = CLOSING[inside[0]] ?? "";
  const from = marks ? 1 : 0;
  let end = -1;
  if (!marks) end = bold ? inside.indexOf("**") : -1;
  else {
    for (let j = from; j < inside.length && end < 0; j++) {
      if (marks.includes(inside[j]) && !/^[\p{Alphabetic}\p{N}]/u.test(inside.slice(j + 1, j + 3))) end = j;
    }
  }
  if (end >= 0) {
    const value = inside.slice(from, end).replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
    let stop = w.start + bold + end + (marks ? 1 : 0);
    if (bold && text.startsWith("**", stop)) stop += 2;
    if (value && length(value) <= 64) {
      let next = i;
      while (next < ws.length && ws[next].start < stop) next++;
      return { start: w.start, end: stop, value, quoted: true, next };
    }
  }
  let groups = 0;
  while (groups < 8 && ws[i + groups]?.line === w.line && /^[0-9]{4}$/.test(ws[i + groups].word)) groups++;
  if (groups >= 4) {
    const last = ws[i + groups - 1];
    const value = ws.slice(i, i + groups).map((g) => g.word).join("");
    return { start: w.at, end: last.at + 4, value, quoted: false, next: i + groups };
  }
  return trimmed(text, w.start, w.end, i + 1);
}

function trimmed(text: string, from: number, end: number, next: number): Value | undefined {
  const raw = text.slice(from, end);
  if (length(raw) > 4096) return;
  let v = trimStart(raw, "\"'“„«‘`*(");
  const start = end - v.length;
  while (v) {
    const c = v[v.length - 1];
    const rest = v.slice(0, -1);
    const off = c === "!" ? raw.endsWith("!!") || rest.endsWith("!") || !opaque(rest)
      : c === ")" ? !rest.includes("(")
      : c === "]" ? !rest.includes("[")
      : c === "}" ? !rest.includes("{")
      : c === ">" ? !rest.includes("<")
      : ".,;:?…\"'“”«»‘’`*".includes(c);
    if (!off) break;
    v = rest;
  }
  if (v) return { start, end: start + v.length, value: v, quoted: false, next };
}

function valueBefore(text: string, ws: Word[], i: number): Value | undefined {
  const last = i - 1;
  if (last < 0 || ws[last].line !== ws[i].line || ws[last].stop > 0) return;
  for (let j = Math.max(0, last - 7); j <= last; j++) {
    if (ws[j].line !== ws[i].line || (j < last && ws[j].at === ws[j].start)) continue;
    const v = valueAt(text, ws, j);
    if (v?.next === i) return v;
  }
}

const signed = (v: string) => /[!@#$%^*?+~§€£]/.test(v);
const digits = (v: string) => v.replace(/[^0-9]/g, "").length;
const opaque = (v: string) => (letter(v) ? digits(v) > 0 || signed(v) : digits(v) >= 3 && signed(v));
const ticket = (v: string) => /^[A-Z]*-[0-9]*$/.test(v);
const strong = (v: string) =>
  length(v) >= 8 && letter(v) && digits(v) > 0
  && (signed(v) || digits(v) > 2 || (/\p{Uppercase}/u.test(v) && /\p{Lowercase}/u.test(v)))
  && !ticket(v);

function everyday(d: string): boolean {
  const steps = (by: number) => [...d].slice(1).every((c, i) => Number(c) - Number(d[i]) === by);
  return steps(0) || steps(1) || steps(-1) || d.endsWith("000") || is("port", d)
    || ((d.length === 4 || d.length === 8) && /^(19|20)/.test(d));
}

function fits(kind: Kind, sure: boolean, v: Value, ws: Word[]): boolean {
  const text = v.value;
  const low = text.toLowerCase();
  const n = length(text);
  const number = /^[0-9]+$/.test(text);
  const path = !(kind === "key" && n >= 32 && text !== low);
  if (is("common", low)
    || (["code", "blank", "version", "date", "tech", "amount"] as const).some((s) => shaped(s, low))
    || (path && shaped("address", low))
    || low.split(/[-_.=]/).some((p) => p === "pass" || kindOf(p))) return false;
  const last = ws[v.next - 1];
  const next = ws[v.next];
  if (number && last.stop === 0 && next?.line === last.line && is("unit", next.low)) return false;
  if (kind === "pin") return number && n >= 4 && n <= 10 && !everyday(text);
  if (kind === "code") {
    const d = text.replace(/[^0-9]/g, "");
    return shaped("keypad", low) && d.length >= 4 && !everyday(d);
  }
  if (kind === "key") {
    const signs = text.replace(/[^A-Za-z0-9]/g, "").replace(/[A-Za-z]+/g, "a").replace(/[0-9]+/g, "0");
    return sure && shaped("opaque", text) && signs.length > 3 && digits(text) >= 3;
  }
  if (n > 64 || n < (v.quoted ? 4 : 6)) return false;
  if (!sure) return strong(text) || (v.quoted && opaque(text));
  if (v.quoted && (!opaque(text) || text.includes(" "))) return !number && !says(low);
  const parts = text.split("-");
  return opaque(text) || (number && !everyday(text))
    || (parts.length > 3 && parts.every((p) => length(p) > 3 && [...p].every(letter)));
}

function says(low: string): boolean {
  const [first = "", ...rest] = low.split(/\p{White_Space}+/u).filter(Boolean);
  return (["state", "stop", "own", "link"] as const).some((l) => is(l, first))
    || rest.some((w) => is("state", w) || is("unit", w));
}

function keyAt(ws: Word[], i: number): Key | undefined {
  const w = ws[i];
  if (w.sign || w.code) return;
  const word = bare(w.word);
  const next = (n: number) => ws[i + n]?.low ?? "";
  let found: [Kind, string, string[]] | undefined;
  let to = i;
  if (w.low === "mot" && next(1) === "de" && next(2) === "passe") {
    found = ["password", "password", []];
    to = i + 2;
  } else if (w.low === "pass" && (next(1) === ":" || next(1) === "=")) found = ["password", "password", []];
  else found = keyword(word);
  if (!found) return;
  let [kind, what, head] = found;
  const pin = kind === "code" && i > 0 && ws[i - 1].stop === 0 && is("pin", ws[i - 1].low);
  if (pin) [kind, what] = ["pin", "PIN"];
  const [before, from] = named(ws, pin ? i - 1 : i);
  const all = [...before, ...head];
  const any = (list: List) => all.some((n) => is(list, n.toLowerCase()));
  if (any("once") || (kind === "key" && any("public"))) return;
  if (kind === "key" && any("wifi")) [kind, what] = ["password", "password"];
  let j = from;
  while (j > 0 && is("own", ws[j - 1].low)) j--;
  if (j > 1 && is("link", ws[j - 1].low) && is("noun", ws[j - 2].low)) return;
  const postal = pin || w.low === "pincode" || w.low === "pin-code";
  return { kind, what, names: all, from, to, postal, tied: word.length < w.word.length };
}

function opens(key: Key, all: string[], value: string): boolean {
  const place = all.some((n) => is("place", n.toLowerCase()));
  if (key.kind !== "code") return place || !(key.postal && value.length === 6);
  const own = key.names[key.names.length - 1]?.toLowerCase();
  return place && (own === undefined || is("place", own) || is("entry", own));
}

const ends = (ws: Word[], i: number) =>
  !ws[i] || ws[i].line !== ws[i - 1].line || ws[i - 1].stop > 0 || ws[i].sign || is("join", ws[i].low) || is("link", ws[i].low);

function changes(ws: Word[], i: number): boolean {
  for (let j = i - 1; j >= Math.max(0, i - 8) && ws[j].stop < 2 && ws[j].line === ws[i].line; j--) {
    if (is("change", ws[j].low)) return true;
  }
  return false;
}

function forward(text: string, ws: Word[], key: Key): Hit | undefined {
  const last = ws[key.to];
  let at = key.to + 1;
  const next = ws[at];
  if (!next || (!next.sign && next.line === last.line && (last.stop === 2 || is("noun", next.low)))) return;
  const change = changes(ws, key.from);
  let all: string[] = [];
  let user: string | undefined;
  for (let k = 0; k < 2; k++) {
    const w = ws[at];
    if (!w || w.line !== last.line || ws[at - 1].stop > 0 || !is("link", w.low) || (change && is("to", w.low))) break;
    const p = phrase(ws, at);
    if (!p) break;
    if (!all.length) all = p.names;
    user ??= p.user;
    at = p.next;
  }
  all = [...all, ...key.names];
  let [v, sure] = tie(ws, at, change);
  if (key.tied && at === key.to + 1) sure = true;
  if (!ws[v]) return;
  const gap = ws[v].line - ws[v - 1].line;
  const value = valueAt(text, ws, v);
  if (!value) return;
  const before = ws[v - 1];
  if (value.quoted && is("to", before.low)) sure = true;
  const open = before.stop === 0 && (before.sign || is("be", before.low));
  const alone = ws[value.next]?.line !== ws[value.next - 1].line;
  if (gap > 0 && !(open && sure && gap < 3 && alone)) return;
  if (!all.length) all = after(ws, value.next);
  if (!opens(key, all, value.value)) return;
  if (!sure && !is("to", before.low) && (!ends(ws, value.next)
    || ((key.kind === "pin" || key.kind === "code") && !all.some((n) => is("place", n.toLowerCase())) && last.word !== "PIN"))) return;
  if (fits(key.kind, sure, value, ws)) return { value, kind: key.kind, what: key.what, names: all, user, from: key.from };
}

function backward(text: string, ws: Word[], key: Key): Hit | undefined {
  if (!ends(ws, key.to + 1)) return;
  const line = ws[key.to].line;
  let from = key.from;
  while (from > 0 && ws[from - 1].line === line && is("own", ws[from - 1].low)) from--;
  if (from === 0 || ws.slice(from, key.from).some((w) => is("any", w.low))) return;
  const as = ws[from - 1];
  let value: Value | undefined;
  let sure = false;
  if (as.line === line && is("as", as.low)) {
    value = valueBefore(text, ws, from - 1);
    sure = is("be", as.low);
  } else {
    value = valueBefore(text, ws, from);
    let first = Math.max(0, from - 8);
    while (value && ws[first].start < value.start) first++;
    if (from === key.from || first <= 0 || !is("be", ws[first - 1].low)) return;
  }
  if (!value) return;
  const p = ws[key.to].stop === 0 ? phrase(ws, key.to + 1) : undefined;
  const all = [...(p?.names ?? []), ...key.names];
  if (opens(key, all, value.value) && fits(key.kind, sure, value, ws)) {
    return { value, kind: key.kind, what: key.what, names: all, user: p?.user, from: key.to };
  }
}

function after(ws: Word[], i: number): string[] {
  const w = ws[i];
  if (!w || w.line !== ws[i - 1].line || ws[i - 1].stop > 0 || !is("for", w.low)) return [];
  const p = phrase(ws, i);
  return p && ends(ws, p.next) ? p.names : [];
}

function userOk(word: string): boolean {
  const low = word.toLowerCase();
  return shaped("user", low) && (low.includes("@") || !shaped("address", low))
    && !(["state", "stop", "own", "be", "still", "link", "noun", "user", "login"] as const).some((l) => is(l, low))
    && !keyword(word);
}

function pair(text: string, ws: Word[], i: number): [string, Value] | undefined {
  const w = ws[i];
  if (!w || w.sign || w.code) return;
  let user = w.word;
  let value: Value | undefined;
  if (ws[i + 1] && bar(ws[i + 1].low) && ws[i + 1].line === w.line) {
    value = valueAt(text, ws, i + 2);
    if (value && ws[value.next - 1].line !== w.line) return;
  } else {
    const cut = w.word.search(/[/:|]/);
    if (cut < 0) return;
    user = w.word.slice(0, cut);
    value = trimmed(text, w.at + cut + 1, w.end, i + 1);
  }
  if (value && userOk(user) && (digits(value.value) > 1 || signed(value.value)) && fits("password", true, value, ws)) return [user, value];
}

function login(text: string, ws: Word[], i: number): Hit | undefined {
  const w = ws[i];
  const cut = w.low.lastIndexOf("-");
  const joined = cut >= 0 && is("login", w.low.slice(cut + 1));
  const word = joined ? w.low.slice(cut + 1) : w.low;
  const noun = is("login", word);
  const verb = is("enter", word);
  if (w.sign || w.code || !(noun || verb) || w.stop > 0) return;
  const [before, from] = named(ws, i);
  let all = joined ? [...before, w.word.slice(0, cut)] : before;
  let at = i + 1;
  if (verb && (ws[at]?.low === "in" || ws[at]?.low === "on")) at++;
  let user: string | undefined;
  const p = phrase(ws, at);
  if (p) {
    all = [...p.names, ...all];
    user = p.user;
    at = p.next;
  }
  let [v, sure] = tie(ws, at, false);
  if (!(sure && noun)) {
    if (!ws[at] || !is("with", ws[at].low)) return;
    v = at + 1;
  }
  const found = pair(text, ws, v);
  if (found) return { value: found[1], kind: "password", what: "password", names: all, user: user ?? found[0], from };
}

function later(text: string, ws: Word[], i: number, out: Hit[]): Hit | undefined {
  const w = ws[i];
  if (w.sign || w.code) return;
  const n = ws[i + 1];
  const nextIs = !!n && n.line === w.line && (n.sign || is("be", n.low));
  if (is("one", w.low) && nextIs) {
    const last = out[out.length - 1];
    if (!last || last.from >= i) return;
    const [v, sure] = tie(ws, i + 1, false);
    const value = valueAt(text, ws, v);
    if (value && sure && fits(last.kind, sure, value, ws)) return { ...last, value, from: i };
    return;
  }
  const at = is("its", w.low) ? i : is("it", w.low) && nextIs ? i + 1 : -1;
  if (at < 0) return;
  const near: number[] = [];
  for (let j = i - 1; j >= Math.max(0, i - 12) && w.line - ws[j].line < 2; j--) near.push(j);
  const door = near.find((j) => is("enter", ws[j].low) || is("login", ws[j].low));
  const v = tie(ws, at + 1, false)[0];
  const found = door === undefined ? undefined : pair(text, ws, v);
  if (door !== undefined && found) {
    const to = [door + 1, door + 2].filter((k) => k < i).map((k) => phrase(ws, k)).find(Boolean);
    return { value: found[1], kind: "password", what: "password", names: to ? to.names : named(ws, door)[0], user: found[0], from: door };
  }
  let key: Key | undefined;
  for (const j of near) if ((key = keyAt(ws, j))) break;
  if (!key || (ws[key.to + 1] && is("noun", ws[key.to + 1].low))) return;
  const { to } = key;
  if (out.some((h) => h.value.next > to && h.value.next <= i)) return;
  const p = ws[to].stop === 0 ? phrase(ws, to + 1) : undefined;
  const all = [...(p?.names ?? []), ...key.names];
  const value = valueAt(text, ws, v);
  if (value && (value.quoted || strong(value.value) || key.kind !== "password") && ws[v].line === w.line
    && opens(key, all, value.value) && fits(key.kind, true, value, ws)) {
    return { value, kind: key.kind, what: key.what, names: all, from: key.from };
  }
}

const heads = (w: Word) => keyword(w.word)?.[0] === "password" || is("login", w.low);

function listed(text: string, ws: Word[], i: number): Hit[] {
  const out: Hit[] = [];
  const head = ws[i];
  if (head.code || !heads(head)) return out;
  if (ws[i + 1]?.low !== ":" || ws[i + 1].line !== head.line || !ws[i + 2] || ws[i + 2].line === head.line) return out;
  let at = i + 2;
  let line = head.line;
  while (ws[at] && ws[at].line <= line + (out.length ? 1 : 2)) {
    line = ws[at].line;
    let end = at;
    while (ws[end]?.line === line) end++;
    const from = at + (ws[at].sign ? 1 : 0);
    let sign = from;
    while (sign < end && !ws[sign].sign) sign++;
    if (sign === end) break;
    at = end;
    // (Another heading: what is below it is its own.)
    if (sign === end - 1 && sign > from && heads(ws[sign - 1])) break;
    if (sign === from || sign - from > 4 || !ws.slice(from, sign).every((w) => names(w) && w.at === w.start)) continue;
    const both = pair(text, ws, sign + 1);
    const value = both ? both[1] : valueAt(text, ws, sign + 1);
    if (!value || !(both || (opaque(value.value) && fits("password", true, value, ws))) || !ends(ws, value.next)) continue;
    out.push({ value, kind: "password", what: "password", names: called(ws.slice(from, sign)), user: both?.[0], from });
  }
  return out;
}

function more(text: string, ws: Word[], first: Hit, many: boolean): Hit[] {
  const out: Hit[] = [];
  let at = first.value.next;
  while (ws[at] && ws[at].line === ws[at - 1].line && ws[at - 1].stop < 2) {
    const and = is("and", ws[at].low) || bar(ws[at].low);
    if (!and && ws[at - 1].stop === 0) break;
    if (and) at++;
    let all = first.names;
    const other = ws[at] && is("for", ws[at].low) ? phrase(ws, at) : undefined;
    if (other) {
      all = other.names;
      at = other.next;
      if (ws[at] && is("its", ws[at].low)) at++;
      at = tie(ws, at, false)[0];
    } else if (!many) break;
    const value = valueAt(text, ws, at);
    if (!value || !fits(first.kind, true, value, ws) || !(value.quoted || first.kind !== "password" || strong(value.value))) break;
    at = value.next;
    out.push({ value, kind: first.kind, what: first.what, names: all, from: first.from });
  }
  return out;
}

function addressed(text: string, ws: Word[]): Hit[] {
  const out: Hit[] = [];
  let at = 0;
  let last = 0;
  for (const m of text.matchAll(new RegExp(`://${LOGIN}`, "giu"))) {
    const [all, user, value, site] = m;
    const scheme = new RegExp(`${SCHEME}$`, "iu").exec(text.slice(Math.max(last, m.index - 40), m.index))?.[1];
    if (!scheme) continue;
    last = m.index + all.length;
    const start = m.index + 3 + user.length + 1;
    while (at + 1 < ws.length && ws[at + 1].start <= start) at++;
    const found: Value = { start, end: start + value.length, value, quoted: false, next: at + 1 };
    if (ws[at].code || !fits("password", true, found, ws)) continue;
    const low = site.toLowerCase();
    const web = is("web", scheme.toLowerCase());
    const name = host(low) ?? (low !== "localhost" && shaped("name", low) ? low : "");
    const title = name || (web ? "" : scheme.toLowerCase());
    out.push({ value: found, kind: "password", what: "password", names: title ? [title] : [], user, from: at });
  }
  return out;
}

function username(ws: Word[], hit: Hit, all: Hit[]): [string, string[]] | undefined {
  const line = ws[hit.from].line;
  // Where the password before this one ends.
  let before = 0;
  for (const h of all) if (h !== hit && h.value.next <= hit.from) before = Math.max(before, h.value.next);
  const at = (j: number): [string, string[]] | undefined => {
    const w = ws[j];
    if (w.sign || w.code || w.stop > 0 || !(is("user", w.low) || is("user", w.low.split(/[-_]/).pop()!))) return;
    const [v, sure] = tie(ws, j + 1, false);
    const name = ws[v];
    if (!name || name.line !== w.line || !userOk(name.word)) return;
    if (sure || ends(ws, v + 1) || keyword(ws[v + 1].word)) return [name.word, named(ws, j)[0]];
  };
  for (let j = hit.from - 1; j >= Math.max(0, hit.from - 16) && line - ws[j].line <= 3 && j >= before; j--) {
    const found = at(j);
    if (found) return found;
  }
  const next = hit.value.next;
  for (let j = next; j < Math.min(next + 8, ws.length) && ws[j].line - line < 3 && !keyAt(ws, j); j++) {
    const found = at(j);
    if (found) return found;
  }
}

function around(ws: Word[], from: number): string[] {
  const line = ws[from].line;
  const titled = (sign: number) => {
    const word = ws[sign - 1];
    return named(ws, word?.line === ws[sign].line && keyword(word.word) ? sign - 1 : sign)[0];
  };
  if (from > 0 && ws[from - 1].line === line && ws[from - 1].sign) {
    const all = titled(from - 1);
    if (all.length) return all;
  }
  for (let j = from - 1; j >= Math.max(0, from - 200) && line - ws[j].line < 5; j--) {
    if (ws[j].low !== ":" || ws[j].line >= line || ws[j + 1].line <= ws[j].line) continue;
    let k = j;
    while (k > Math.max(0, j - 40) && ws[k - 1].line === ws[j].line) k--;
    let all: string[] | undefined;
    for (; k < j && !all; k++) all = phrase(ws, k)?.names;
    all ??= titled(j);
    if (all.length) return all;
    break;
  }
  for (let j = from - 1; j >= Math.max(0, from - 10); j--) {
    if (line - ws[j].line < 2 && !ws[j].code && is("wifi", ws[j].low)) return called([ws[j]]);
  }
  for (let j = from - 1; j >= Math.max(0, from - 24); j--) {
    if (!is("enter", ws[j].low) || ws[j].sign) continue;
    for (let k = j + 1; k < Math.min(j + 3, from); k++) {
      const p = phrase(ws, k);
      if (p) return p.names;
    }
  }
  return [];
}

function title(all: string[], what: string): string {
  const spelled = rules.spelled as Record<string, string>;
  const parts = [...all.map((n) => (Object.hasOwn(spelled, n.toLowerCase()) ? spelled[n.toLowerCase()] : n)), what];
  const out = parts.join(" ");
  if (/\p{Uppercase}/u.test(parts[0])) return out;
  const [first = ""] = out;
  return first.toUpperCase() + out.slice(first.length);
}

/** The passwords, PINs, codes and keys typed in `text`, in order, not overlapping. */
export function findTyped(text: string): Typed[] {
  const ws = words(text);
  const out = addressed(text, ws);
  const add = (hit: Hit) => {
    if (!out.some((h) => hit.value.start < h.value.end && h.value.start < hit.value.end)) out.push(hit);
  };
  for (let i = 0; i < ws.length; i++) {
    listed(text, ws, i).forEach(add);
    const key = keyAt(ws, i);
    const hit = (key && (forward(text, ws, key) ?? backward(text, ws, key))) ?? login(text, ws, i) ?? later(text, ws, i, out);
    if (hit) [hit, ...more(text, ws, hit, is("many", ws[i].low))].forEach(add);
  }
  const found = out.map((hit) => {
    let { names: all, user } = hit;
    if (hit.kind === "password" && user === undefined) {
      const whose = username(ws, hit, out);
      if (whose) {
        user = whose[0];
        if (!all.length) all = whose[1];
      }
    }
    if (!all.length) all = around(ws, hit.from);
    return { start: hit.value.start, end: hit.value.end, value: hit.value.value, what: title(all.slice(0, 4), hit.what), user };
  });
  return found.sort((a, b) => a.start - b.start);
}

export interface Secret {
  start: number;
  end: number;
  what: string;
  /** Good for minutes. */
  once?: boolean;
  /** Taken out, and kept nowhere: what opens this server, or a Claude account. */
  never?: boolean;
}

const known = (rules.known as [string, string][]).map(([what, shape]) => [what, new RegExp(shape.startsWith("-") ? shape : `\\b(?:${shape})\\b`, "g")] as const);
const codes = (rules.codes as [string, string][]).map(([what, shape]) => [what, new RegExp(shape, shape.startsWith("otpauth") ? "g" : "dgi")] as const);

/** All the server takes out of a message: keys in a known format, what `findTyped` finds (once more in other words as
 *  well) and two-factor codes. `sentences`: whether the server reads those. */
export function findSecrets(text: string, sentences = true): Secret[] {
  const out: Secret[] = [];
  const add = (start: number, end: number, what: string, more?: Partial<Secret>) => {
    if (!out.some((s) => start < s.end && s.start < end)) out.push({ start, end, what, ...more });
  };
  for (const [what, shape] of known) for (const m of text.matchAll(shape)) {
    const never = /^(Tessera|Claude)/.test(what);
    if (never || !/example|xxxxxxxx|XXXXXXXX|00000000|\.\.\.|EXAMPLE/.test(m[0])) add(m.index, m.index + m[0].length, what, never ? { never } : undefined);
  }
  if (sentences) {
    const typed = findTyped(text);
    for (const { start, end, what } of typed) add(start, end, what);
    const done = new Set<string>();
    for (const { value, what } of typed.sort((a, b) => b.value.length - a.value.length)) {
      if (done.has(value)) continue;
      done.add(value);
      const word = (c: string | undefined) => !!c && /[\p{Alphabetic}\p{N}_]/u.test(c);
      for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + value.length)) {
        const end = at + value.length;
        if (!(word(value[0]) && word(text[at - 1])) && !(word(value.at(-1)) && word(text[end]))) add(at, end, what);
      }
    }
  }
  for (const [what, shape] of codes) for (const m of text.matchAll(shape)) {
    const [start, end] = m.indices?.[1] ?? [m.index, m.index + m[0].length];
    const seed = text.slice(start, end);
    // A key, not words: one case throughout, and a digit in it.
    if (/^Two/.test(what) && m.indices && !(/[2-7]/.test(seed) && (seed === seed.toUpperCase() || seed === seed.toLowerCase()))) continue;
    add(start, end, what, /^One/.test(what) ? { once: true } : undefined);
  }
  return out.sort((a, b) => a.start - b.start);
}
