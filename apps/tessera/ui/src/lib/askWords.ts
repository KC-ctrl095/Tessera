// What a waiting call wants, in words for the person who decides (components/chat/Approval.tsx). The title
// can be the agent's own and can be wrong: what would run, be written or be said stands under it, in full.
import type { ApprovalRequest } from "../proto/ApprovalRequest";
import { OWN, described, runsTests } from "./liveToolLabel";
import { isMachineTool, machineCall } from "./machines";
import { describeSchedule } from "./schedule";
import { stepWords } from "./stepWords";
import { state } from "./store";
import { argsObject, toolPresentation } from "./tools";
import { tildify, truncate } from "./util";

export interface Wants {
  title: string;
  /** The title is the agent's own words. */
  own?: boolean;
  /** Exactly what it is about. Empty where the title already is all of it. */
  exact: string;
  /** Written for people, not code. */
  prose?: boolean;
  /** Where that would happen: "in ~/garden-planner on this server". */
  where: string;
  /** What a yes says, where "Allow once" isn't it. */
  yes?: string;
  /** What else there is to say: why it asks, or what the agent calls it. */
  why: string;
}

type Args = Record<string, unknown>;
const text = (v: unknown) => (typeof v === "string" ? v : "");

// What hides, reorders or overwrites part of a line is spelled out, as the server does it for the
// commands it sends (crates/proto/src/hidden.rs unseen). Prose keeps the joiners emoji and scripts need, and a picture
// or a key its sign for one (U+FE0F).
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;
export const visible = (s: string, prose = false) => s.replace(HIDDEN, (c, at: number) => {
  if (prose && /[\u200c\u200d\ufe0e]/.test(c) && s[at - 1] > "\x7f" && !/[\u200b-\u200f]/.test(s[at - 1] + s[at + 1])) return c;
  if (c === "\ufe0f" && /(?:\p{Extended_Pictographic}|[\d#*])$/u.test(s.slice(Math.max(at - 2, 0), at))) return c;
  return c === "\r" ? "\\r" : `\\u{${c.codePointAt(0)!.toString(16)}}`;
});

/** Somebody else's words. Quotes in them are plain ones: none ends them early. */
const quoted = (s: string) => `“${visible(s.replace(/[“”„‟«»❝❞〝〞＂]/g, '"'))}”`;

const TAKES_E = /(?:Captur|Chang|Choos|Clos|Creat|Declin|Approv|Messag|Mov|Not|Prepar|Remov|Renam|Sav|Schedul|Shar|Stor|Tak|Typ|Updat|Us|Writ)$/;
/** The words of a step that runs, for one that waits: "Writing notes.md" → "Write notes.md". */
export function asked(words: string): string {
  return words.replace(/^(\p{Lu}\p{Ll}+?)ing(?![\p{L}])/u, (_, stem: string) =>
    stem === "Edit" ? "Change" : TAKES_E.test(stem) ? `${stem}e` : stem.replace(/([bgnpt])\1$/, "$1"));
}

/** What a call was given and its card doesn't say yet: whatever is left at the end stands on it as it is (`given`). */
type Left = Args;
/** The first of these that is a text. From then on the card has shown it. */
function take(o: Args, left: Left, ...names: string[]): string {
  const name = names.find((n) => text(o[n]));
  if (name) delete left[name];
  return name ? text(o[name]) : "";
}
const drop = (left: Left, ...names: string[]) => { for (const n of names) delete left[n]; };

/** Each thing of a call, as it is. `empty`: an add-on may do something else for nothing ("delete rows", where: nothing),
 *  Tessera's own tools and Claude Code's never do. */
const given = (o: Args, empty = false) => Object.entries(o).filter(([, v]) => empty || (v != null && v !== ""))
  .map(([k, v]) => `${k.replace(/[_\s]+/g, " ")}: ${v == null || v === "" ? "(empty)" : typeof v !== "string" ? JSON.stringify(v) : v.includes("\n") ? `\n${v}` : v}`).join("\n");
/** Numbers that only say how much of it, or how long at most: they are in Details. */
const bounds = (o: Args, left: Left, ...names: string[]) => drop(left, ...names.filter((n) => typeof o[n] === "number"));
const paragraphs = (...all: string[]) => all.filter(Boolean).join("\n\n");

const marked = (mark: string, v: string) => v && v.replace(/\n$/, "").split("\n").map((l) => `${mark} ${l}`).join("\n");
/** One change to a file, line by line: what goes and what comes. `numbered`: one of `lines`. */
function change(e: Args, left: Left, numbered = false): string {
  // Lines by their number are only written: nothing else beside them counts.
  if (numbered && (typeof e.at === "string" || typeof e.at === "number")) {
    drop(left, "at");
    return [`line ${e.at}${text(e.text) ? "" : ": removed"}`, marked("+", take(e, left, "text"))].filter(Boolean).join("\n");
  }
  const all = ["all", "replace_all"].filter((k) => typeof e[k] === "boolean");
  drop(left, ...all);
  const comes = take(e, left, "new", "new_string", "new_source");
  return [all.some((k) => e[k]) ? "everywhere" : "", marked("-", take(e, left, "old", "old_string")), e.new_source === "" && !comes ? "(empty)" : marked("+", comes)].filter(Boolean).join("\n");
}
/** All of a call's changes: `lines` or `replace`, Claude Code's `edits`, or the one it is itself. */
function changes(o: Args, left: Left, lists: string[]): string {
  const key = lists.find((k) => Array.isArray(o[k]) && (o[k] as unknown[]).every((e) => e && typeof e === "object"));
  if (!key) return change(o, left);
  delete left[key];
  return (o[key] as Args[]).map((e) => {
    const more = { ...e }, line = change(e, more, key === "lines");
    return [line, given(more)].filter(Boolean).join("\n");
  }).join("\n\n");
}

const base = (path: string) => path.replace(/[/\\]+$/, "").split(/[/\\]/).at(-1) || path;
/** The server's idea of a blank (Rust's `trim`), which isn't quite this language's. */
const trimmed = (s: string) => s.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
/** The files a patch changes and those it deletes. None after its first line is left out, wherever it seems to end
 *  (crates/core/src/tools/patch.rs `parse`). */
function patched(patch: string): { changed: string[]; gone: string[] } {
  const lines = patch.split("\n"), changed = new Set<string>(), gone = new Set<string>();
  for (const line of lines.slice(begins(lines) + 1)) {
    const m = FILE.exec(line);
    if (m) (m[1] === "Delete File" ? gone : changed).add(trimmed(m[2]));
  }
  return { changed: [...changed], gone: [...gone] };
}
const FILE = /^\*\*\* (Add File|Update File|Move to|Delete File):(.*)$/s;
const begins = (lines: string[]) => lines.findIndex((l) => trimmed(l) === "*** Begin Patch");
/** A patch as changes stand on every card: each file, what goes and what comes. Read as the server reads it (`parse`);
 *  what belongs to no file stands there as it is. */
function changed(patch: string): string {
  const lines = patch.split("\n").map((l) => l.replace(/\r$/, "")), from = begins(lines), out = lines.slice(0, Math.max(from, 0));
  let part = "", gap = 0;
  for (const line of lines.slice(from + 1)) {
    const file = FILE.exec(line), name = trimmed(file?.[2] ?? "");
    // (Empty lines before the next file only keep the two apart.)
    if (file || !part) gap = 0;
    if (file) {
      if (file[1] !== "Move to") part = file[1], out.length && out.push("");
      out.push({ "Add File": `${name}: new`, "Update File": name, "Move to": `becomes ${name}`, "Delete File": `${name}: deleted` }[file[1]]!);
      if (part === "Delete File") part = "";
    } else if (!line) gap++;
    else if (/^\*\*\* (?!End of File)/.test(line) || !part) {
      part = "";
      if (trimmed(line) !== "*** End Patch") out.push(line);
    } else {
      const fresh = part === "Add File";
      for (; gap; gap--) out.push(fresh ? "+ " : "  ");
      const at = !fresh && /^@@(.*)$/s.exec(line);
      // (Where in the file the next change stands. The first one needs no sign, and the numbers say nothing.)
      if (at) (/^[-+ ] /.test(out.at(-1)!) || trimmed(at[1])) && out.push(`… ${trimmed(at[1]).replace(/^[-+\d, @]+$/, "")}`.trimEnd());
      else if (fresh) out.push(`+ ${line.replace(/^\+/, "")}`);
      else if (line !== "*** End of File") out.push(/^[-+ ]/.test(line) ? `${line[0]} ${line.slice(1)}` : `  ${line}`);
    }
  }
  return out.join("\n");
}
const some = (does: string, all: string[]) => all.length ? `${does} ${base(all[0])}${all.length > 1 ? ` and ${all.length - 1} more` : ""}` : "";

/** What a computer does there, besides its files and commands, is one line (lib/machines.ts `machineCall`): what of it that says. */
const SAID: Readonly<Record<string, readonly string[]>> = { ls: ["path"], click: ["x", "y"], move: ["x", "y"], drag: ["x", "y", "to_x", "to_y"], scroll: ["x", "y", "dx", "dy"], type: ["text"], key: ["keys"] };
function onScreen(action: string, o: Args, left: Left) {
  drop(left, "action", ...(Object.hasOwn(SAID, action) ? SAID[action] : []));
  const other = o.button === "right" || o.button === "middle";
  if (action === "click" && (other || o.button === "left")) drop(left, "button");
  if (action === "click" && (o.clicks === 1 || (o.clicks === 2 && !other))) drop(left, "clicks");
  if (typeof o.screen === "number") drop(left, "screen");
  if (o.look === false || (o.look === true && action !== "screenshot")) drop(left, "look");
}

function schedule(o: Args, left: Left): Omit<Wants, "where" | "why"> {
  const { action } = o, makes = action === "create";
  // One that is there is called what it is called: a name with it is only what it would get, or not true.
  const job = makes ? undefined : state.jobs.find((j) => j.id === o.id);
  const name = makes ? take(o, left, "name").trim() : job?.name;
  if (job) drop(left, "id", ...(o.name === job.name ? ["name"] : []));
  const at = take(o, left, "schedule").trim();
  const words = at && describeSchedule(at);
  const when = !at ? "" : /^(?:Custom|Invalid)/.test(words) ? `, at ${at}` : `, ${words[0].toLowerCase()}${words.slice(1)}`;
  const does = { create: "New", update: "Change the", delete: "Delete the", end: "End the" }[text(action)];
  if (does) drop(left, "action");
  // (That nobody watches it then is what a schedule is.)
  if (o.unattended === true) drop(left, "unattended");
  const says = take(o, left, "message", "prompt").trim(), exact = paragraphs(says, given(left));
  // One to set up reads like the task it becomes: "Every day at 8:00 AM · Water the plants". More than one line stands under it.
  if (makes && at) return { title: `${/^(?:Custom|Invalid)/.test(words) ? at : words} · ${name || says.split("\n")[0]}`, exact: exact === (name || says) && !exact.includes("\n") ? "" : exact, prose: true, yes: "Set it up" };
  return { title: `${does ?? "Change the"} schedule${name ? ` ${quoted(name)}` : ""}${when}`, exact, prose: true };
}

/** A rule of the chat or a computer asks, whatever the call does ("Desktop asks before every action"). The server names
 *  the computer in the call (tools/machines.rs); the same words anywhere else are part of what it does. */
const asksAnyway = (reason: string, machine: string) => ["This chat", "Claude Code", machine].some((who) => who && reason.startsWith(`${who} asks before `));

/** `folder`: the chat's own, for servers that don't say where a call would run. */
export function wants(r: ApprovalRequest, folder?: string): Wants {
  // A helper's card says so in its first line, for apps that can't show its name.
  const said = r.summary.replace(/^A helper is waiting\.\n/, "");
  const kinds = toolPresentation(r.tool, r.arguments).kind;
  const kind = (Object.hasOwn(OWN, kinds) ? OWN[kinds] : kinds).split(":")[0];
  const o: Args = { ...argsObject(r.arguments) }, left: Left = { ...o };
  // Claude Code writes its own tools' names with a capital. They go by `file_path`, Tessera's by `path`.
  const claude = /^[A-Z]/.test(r.tool);
  const action = text(o.action);
  const machine = isMachineTool(r.tool) ? machineCall(r.arguments, said, true) : null;
  const patch = kind === "edit" && !claude ? take(o, left, "patch") : "";
  const runs = kind === "bash" || (!!machine && action === "run");
  const names = claude ? ["file_path", "notebook_path", "path"] : ["path", "file_path", "notebook_path"];
  const opens = /^(?:read|write|edit)$/.exec(machine ? action : kind)?.[0];
  const path = opens && !patch ? take(o, left, ...names) : "";
  const files = !!path || !!patch;
  const touches = patched(patch);
  // (The ones the server asks about first: `named` in crates/core/src/engine/chat_now.rs.)
  const about = (r.reason ?? "").split("\n").slice(1), asks = (p: string) => +about.some((a) => a === p || a.endsWith(`/${p.replace(/^[.~]?\//, "")}`));
  for (const list of [touches.changed, touches.gone]) list.sort((a, b) => asks(b) - asks(a));

  // A full path says by itself where the file is.
  const full = files && (patch ? [...touches.changed, ...touches.gone] : [path]).every((p) => /^(?:[~/\\]|[a-z]:)/i.test(p));
  const dir = machine ? (runs ? text(o.cwd) : "") : runs || (files && !full) ? r.folder || (r.helper ? "" : (runs && text(o.cwd)) || folder || "") : "";
  const behind = runs ? ["background", "run_in_background"].filter((k) => o[k] === true) : [];
  // (Another computer has a home folder of its own.)
  const home = state.server?.home, folderNow = dir && (machine ? dir : tildify(dir, home));
  const where = machine || runs || files
    ? [dir && `in ${folderNow === "~" ? "your home folder" : folderNow}`, machine?.machine ? `on ${machine.machine}` : "on this server", o.admin === true && "as administrator", behind.length && "in the background"].filter(Boolean).join(" ")
    : "";
  // What that line says is said. (The server names the computer, by its ID too: tools/machines.rs.)
  if (where && o.admin === true) drop(left, "admin");
  drop(left, ...behind);
  if (runs) bounds(o, left, "timeout");
  if (machine) drop(left, "machine_id", ...(machine.machine ? ["machine"] : []), ...(dir ? ["cwd"] : []));
  const cwd = text(o.cwd).replace(/^\.\/|\/+$/g, "");
  if (runs && cwd && (folderNow === tildify(cwd, home) || folderNow.endsWith(`/${cwd}`))) drop(left, "cwd");

  // An add-on's tool: nothing here knows what its fields mean.
  const addOn = r.tool.startsWith("mcp__");

  // What a command does is the server's to say, in its own words and first. The agent's can be wrong.
  const does = runs && !asksAnyway(r.reason, machine ? text(o.machine) : "") ? r.reason : "";

  const what = (): Omit<Wants, "where" | "why"> => {
    if (runs) {
      const exact = take(o, left, "command") || said;
      // (Not in the background is how a command runs.)
      drop(left, "description", ...(machine ? ["action"] : []), ...["background", "run_in_background"].filter((k) => o[k] === false));
      const own = !does && !!described(o);
      return { title: does || described(o) || (runsTests(o.command) ? "Run the tests" : "Run a command"), ...(!does && { own }), exact: paragraphs(exact, given(left)) };
    }
    if (kind === "schedule") return schedule(o, left);
    if (kind === "message_bot") {
      const bot = take(o, left, "bot"), message = take(o, left, "message") || said;
      if (typeof o.wait === "boolean") drop(left, "wait");
      return { title: `Hand work to ${bot.replace(/^(?=[^@])/, "@")}`, exact: paragraphs(message, given(left)), prose: true };
    }
    // The tool asked for itself, in a sentence of the server's.
    if ((said.trim() && !Object.keys(o).length) || kind === "save_secret") {
      const [line, ...more] = said.split("\n");
      return { title: line, exact: more.join("\n").trim() };
    }
    // An address of the person's own network, from the server's own card (engine/webview.rs): never what an agent wrote beside something else.
    if (kind === "browser" && text(o.site) && Object.keys(o).length === 1) return { title: `Open ${text(o.site)}`, exact: "" };
    if (patch) {
      const all = [...touches.changed, ...touches.gone];
      // One of the two: the server takes no patch beside these.
      drop(left, "lines", "replace", ...(all.includes(text(o.path)) ? ["path"] : []));
      const title = [some("change", touches.changed), some("delete", touches.gone)].filter(Boolean).join(", ") || "Change files";
      // (More than one: their names first, or the last stands below everything the others get.)
      const names = all.length > 1 ? [...touches.changed, ...touches.gone.map((p) => `${p}: deleted`)].join("\n") : "";
      return { title, exact: paragraphs(names, changed(patch), given(left)) };
    }
    if (files) {
      const paths = [path];
      if (opens === "read" && Array.isArray(o.paths) && o.paths.every(text)) paths.push(...o.paths), drop(left, "paths");
      if (machine) drop(left, "action");
      if (opens === "read") bounds(o, left, "offset", "limit", "column");
      const { verb, what } = stepWords(r.tool, { action: o.action, path, paths }, true);
      let title = asked(`${verb} ${what}`), body = "";
      if (opens === "write") body = take(o, left, "content") || (o.content === "" ? "(empty)" : "");
      if (opens === "edit") {
        const cell = r.tool === "NotebookEdit" && { delete: "Delete a cell of", insert: "Add a cell to" }[text(o.edit_mode)];
        if (cell) title = `${cell} ${what}`;
        // (What a cell is made of shows, and changing it is what is done to one.)
        if (r.tool === "NotebookEdit") drop(left, ...(cell || o.edit_mode === "replace" ? ["edit_mode"] : []), ...(/^(?:code|markdown)$/.test(text(o.cell_type)) ? ["cell_type"] : []));
        // (What a deleted cell would say is no change.)
        if (o.edit_mode !== "delete") body = changes(o, left, machine ? [] : claude ? ["edits"] : ["lines", "replace", "edits"]);
        // The version it read: no part of what changes.
        if (/^#?[\dA-Z]{2,8}$/i.test(text(o.tag))) drop(left, "tag");
      }
      return { title, exact: paragraphs([...new Set(paths)].join("\n"), body, given(left)) };
    }
    // The page's own words for what a number or a place points at come from the page, not from here.
    const w = stepWords(machine && Object.hasOwn(SAID, machine.action) && machine.action !== "ls" ? "desktop" : r.tool, kind === "browser" && action === "click" && (text(o.ref) || o.x != null) ? { ...o, text: "" } : o, true);
    const title = asked([w.verb, w.what].filter(Boolean).join(" "));
    if (machine) {
      onScreen(machine.action, o, left);
      return { title, exact: [machine.text, given(left)].filter(Boolean).join("\n") };
    }
    if (text(o.url) && (kind === "web_fetch" || (kind === "browser" && /^(?:open|navigate|needs_user)?$/.test(action)))) {
      if (/^(?:open|navigate)$/.test(action)) drop(left, "action");
      bounds(o, left, "offset", "max_chars");
      return { title, exact: paragraphs(take(o, left, "url"), given(left)) };
    }
    return { title, exact: given(o, addOn) };
  };
  const w = what();
  const line = visible(w.title.trim().replace(/\s+/g, " ")) || "Do something";
  const title = truncate(line[0].toUpperCase() + line.slice(1), 240);
  // A title too long for one stands under it as well.
  const exact = line.length > 240 ? paragraphs(w.title.trim(), w.exact) : w.exact;
  // A command is there whatever the title says.
  return { ...w, title, exact: !runs && exact === title ? "" : visible(exact, w.prose), where: visible(where), why: !does ? visible(r.reason ?? "") : described(o) && quoted(truncate(described(o), 160)) };
}
export { quoted };
