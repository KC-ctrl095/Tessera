// What a `read` brought, taken apart for a person: the lines as they stand in the file, and the number of the first.
// Tessera's own reads begin with `[path#tag] 9 lines` and number the lines `12:text` (crates/core/src/tools/files.rs);
// Claude Code's have the numbers alone (`    12\ttext`). Anything else is left to be shown as it came.

export interface ReadPart {
  /** As the tool named it. */
  path: string;
  /** The file's own lines, without their numbers. */
  text: string;
  /** Number of the first line. */
  first: number;
  lines: number;
  /** How many lines the file has, where that was said. */
  of?: number;
  /** Not the whole file: only some of its lines, or not all of a long one. */
  part?: true;
  /** What was said about it besides. */
  note?: string;
}

const HEAD = /^\[(.+)#\w+\] (?:(\d+) lines|lines \d+-\d+ of (\d+)|(\(empty file\)))$/;
const MORE = /^\[… \d+ more lines\. Continue with offset=\d+\]$/;
/** The end of a line that was too long to send. */
const CUT = /… \[(?:\+\d+ chars|read offset=\d+, column=\d+)\]$/;
/** Claude Code sends no more lines than this unless it is asked to. */
const MOST = 2000;

const drop = (lines: string[]) => {
  while (lines.at(-1) === "") lines.pop();
  return lines;
};

/**
 * The files in the result of a `read` with these arguments, each with its lines, and what stands between them (a folder's
 * list, a file that wasn't there) as it came. Null: nothing here is a file's lines.
 */
export function readParts(result: string, args?: Record<string, unknown>): (ReadPart | string)[] | null {
  const out: (ReadPart | string)[] = [];
  const own = HEAD.test(result.split("\n", 1)[0]) || /^\[.+#\w+\] /m.test(result);
  const row = own ? /^(\d+):(.*)$/ : /^ *(\d+)(?:\t|→)(.*)$/;
  const path = typeof args?.path === "string" ? args.path : "";
  let at: ReadPart | null = null, code: string[] = [], other: string[] = [];
  const end = () => {
    if (at) out.push({ ...at, text: code.join("\n"), lines: code.length, ...(at.of !== undefined && code.length < at.of ? { part: true as const } : {}) });
    if (drop(other).length) out.push(other.join("\n"));
    at = null, code = [], other = [];
  };
  for (const line of result.split("\n")) {
    const head = own ? HEAD.exec(line) : null;
    if (head) {
      end();
      at = { path: head[1], text: "", first: 1, lines: 0, of: +(head[2] ?? head[3] ?? 0) };
      continue;
    }
    const m = row.exec(line);
    if (m && !own && !at && !other.length && path) at = { path, text: "", first: +m[1], lines: 0 };
    // A file's lines follow each other: a number out of turn is part of something else.
    if (m && at && !other.length && (!code.length || +m[1] === at.first + code.length)) {
      if (!code.length) at.first = +m[1];
      const cut = m[2].length > 600 && CUT.test(m[2]);
      if (cut) at.part = true, at.note = "Long lines are cut.";
      code.push(cut ? m[2].replace(CUT, "…") : m[2]);
    } else if (at && MORE.test(line)) at.part = true;
    else if (at && /^\[Tessera removed .+\]$/.test(line)) at.note = line.slice(1, -1);
    // What Claude Code tells its model about the file isn't the file.
    else if (!own && at && line === "<system-reminder>") break;
    else if (line || other.length) {
      if (own && at) end();
      other.push(line);
    }
  }
  const claude = at as ReadPart | null;
  if (!own && claude && (claude.first > 1 || args?.limit !== undefined || code.length >= MOST)) claude.part = true;
  end();
  return out.some((p) => typeof p !== "string") ? out : null;
}

/** "lines 3–9 of 120": which lines of the file these are. Empty for all of it. */
export const partWords = (first: number, lines: number, of?: number) =>
  !lines || (first === 1 && lines === of) ? "" : `${lines === 1 ? `line ${first}` : `lines ${first}–${first + lines - 1}`}${of ? ` of ${of}` : ""}`;
