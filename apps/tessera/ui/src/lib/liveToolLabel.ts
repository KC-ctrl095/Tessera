import { unwrap } from "solid-js/store";
import type { SessionState } from "./store";
import type { Entry } from "../proto/Entry";
import { argsObject, toolPresentation } from "./tools";
import { startsTurn } from "./transcript";
import { fmtTokens } from "./util";
import aliases from "./tool-presentation.json";

// A call still being written has no reliable arguments. Name its purpose without
// displaying any of its partial payload, and get specific once it starts.
const labels: Readonly<Record<string, string>> = {
  read: "Reading files",
  write: "Writing a file",
  edit: "Editing a file",
  bash: "Running a command",
  grep: "Searching file contents",
  glob: "Finding files",
  list: "Listing files",
  job: "Checking a running task",
  web_search: "Searching the web",
  web_fetch: "Reading a web page",
  browser: "Taking a browser step",
  task: "Updating the plan",
  tools: "Loading more tools",
  memory: "Checking saved details",
  recall: "Looking something up",
  skill: "Reading instructions",
  skill_manage: "Changing instructions",
  agent: "Starting a helper",
  agents: "Checking on helpers",
  schedule: "Checking the schedule",
  message_bot: "Waiting for another bot",
  // Mostly asked to draw: the long part of such a call is writing what is drawn.
  whiteboard: "Drawing",
  note: "Checking notes",
  notify: "Posting a notice",
  share_file: "Sharing a file",
  docs: "Looking up help",
  save_secret: "Saving a password or key",
  settings: "Checking settings",
  machines: "Checking a device",
  desktop: "Checking the desktop",
  lsp: "Checking code",
};

// Actions select fixed words. Their actual values, IDs and payloads are never shown.
const actions: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  job: { list: "Checking running tasks", output: "Checking a running task", wait: "Waiting for a running task", kill: "Stopping a running task", wake: "Setting a time to go on" },
  browser: {
    open: "Opening a web page", navigate: "Opening a web page", back: "Going back a page", forward: "Going forward a page",
    reload: "Reloading a web page", snapshot: "Reading a web page", screenshot: "Capturing a web page", show: "Showing a web page",
    tabs: "Checking open tabs", close: "Closing a tab", wait: "Waiting for a page", scroll: "Scrolling a page",
    click: "Clicking on a page", type: "Typing on a page", select: "Choosing an option", press: "Pressing a key", upload: "Uploading a file",
    dialog: "Answering a browser prompt", needs_user: "Handing over the browser",
  },
  memory: { list: "Reading saved details", add: "Saving a detail", replace: "Updating a saved detail", remove: "Removing a saved detail" },
  skill_manage: { create: "Saving instructions", update: "Updating instructions", write_file: "Adding to instructions", delete: "Removing instructions" },
  agents: {
    start: "Starting a helper", status: "Checking on helpers", stop: "Stopping helpers", report: "Reading a helper’s report",
    message: "Messaging a helper", apply: "Applying a helper’s changes", discard: "Discarding a helper’s changes",
    mark: "Noting changes as merged", types: "Listing helper types", define: "Saving a helper type", approve: "Approving a helper’s request", decline: "Declining a helper’s request",
  },
  schedule: { list: "Checking the schedule", create: "Scheduling a task", update: "Updating a scheduled task", delete: "Removing a scheduled task", end: "Ending a scheduled task" },
  whiteboard: { show: "Drawing", ask: "Asking you a question", read: "Reading a visual", look: "Looking at a visual", list: "Listing visuals", delete: "Removing a visual" },
  note: { list: "Listing notes", read: "Reading a note", create: "Creating a note", edit: "Editing a note", update: "Updating a note", image: "Adding a picture to a note" },
  save_secret: { list: "Checking saved passwords and keys", request: "Requesting a password or key" },
  settings: { get: "Reading settings", set: "Changing a setting" },
  machines: { list: "Checking connected devices", run: "Running a command on a device", read: "Reading a file on a device", ls: "Listing files on a device", write: "Writing a file on a device", edit: "Editing a file on a device", screenshot: "Looking at the screen of a device" },
  desktop: { screens: "Checking available screens", screenshot: "Looking at the screen", click: "Clicking on the desktop", move: "Moving the pointer", drag: "Dragging on the desktop", scroll: "Scrolling on the desktop", type: "Typing on the desktop", key: "Pressing a key" },
  lsp: { rename: "Renaming in the code" },
};

/** Claude Code's own tools that have no Tessera counterpart in tool-presentation.json: what each is like, and does. */
export const OWN: Readonly<Record<string, string>> = {
  bash_readonly: "bash", NotebookEdit: "edit", NotebookRead: "read", LS: "list", LSP: "lsp",
  EnterPlanMode: "task", ExitPlanMode: "task", SendMessage: "agents:message", Monitor: "bash",
};

/** A tool of an add-on by the name of what it belongs to ("mcp__calendar__list_events" is calendar's), any other by its own. */
export function toolTitle(rawName: string): string | undefined {
  const name = /^mcp__(.+?)__/.exec(rawName)?.[1].replace(/^(claude_ai|plugin)_/, "") ?? rawName;
  const words = name.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim();
  return /^[\p{L}\p{N} .]{2,32}$/u.test(words) ? words : undefined;
}

/** Does this command run a test suite? A command that writes a file can only mention one. */
export function runsTests(command: unknown): boolean {
  return typeof command === "string" && !command.includes("<<") &&
    /(?:^|&&|[;|\n])[^\S\n]*(?:[A-Z_]+=\S+\s+)*(?:(?:cargo|go|(?:npm|pnpm|yarn|bun|deno|make)(?: run)?) (?:nex)?test\b|(?:npx )?(?:vitest|jest)\b|(?:python3? -m )?pytest\b|node --test\b)/.test(command);
}

const basename = (v: unknown) => typeof v === "string" && v.trim().split(/[/\\]/).at(-1)?.match(/^[\p{L}\p{N}_. -]{1,32}$/u)?.[0].trim();
/** A name an agent or the person gave: a computer, a helper, a bot. */
const called = (v: unknown) => typeof v === "string" ? /^@?[\p{L}\p{N}_. ()-]{1,40}$/u.exec(v.trim())?.[0] : undefined;

/** What its agent says a command does, written for the person who watches (tools/bash.rs `description`). An address in it is told by its host. */
export function described(o: Record<string, unknown> | undefined): string {
  const line = typeof o?.description === "string" ? o.description.trim().split(/\r?\n/)[0].replace(/\b[a-z][a-z\d+.-]*:\/\/(?:[^\s/?#@]*@)?([^\s/?#"'`<>)\]]+)[^\s"'`<>)\]]*/gi, "$1").replace(/[.:]$/, "") : "";
  return line.length > 120 ? `${line.slice(0, 119).trimEnd()}…` : line;
}

/** Where each of a command line's own commands starts. */
function commandStarts(command: string): number[] {
  const at = [0];
  let quote = "", depth = 0;
  for (let i = 0; i < command.length && i < 4000; i++) {
    const c = command[i];
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = "";
    } else if (c === "\\") i++;
    else if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (depth <= 0 && (c === ";" || c === "\n" || ((c === "&" || c === "|") && command[i + 1] === c))) {
      if (c === "&" || c === "|") i++;
      at.push(i + 1);
    }
  }
  return at;
}
const PREPARES = /^(?:cd|pushd|popd|export|set|source|\.|umask|shopt|unset|mkdir|echo|printf|true|:|#.*)(?:\s|$)|^[A-Za-z_]\w*=\S*$/;
const AROUND = /^(?:(?:sudo(?:\s+-\S+)*|nohup|time|exec|command|nice(?:\s+-n\s*\S+|\s+-\d+)?|ionice(?:\s+-\S+)*(?:\s+\d)?|timeout(?:\s+-\S+)*\s+\d\S*|stdbuf(?:\s+-\S+)+|flock(?:\s+-\S+)*\s+\S+|env(?:\s+-u\s+\S+)*|[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*))\s+)+/;
/** A command line from the command that does the work: without the folder, the variables and the limits before it. */
export function commandWords(command: string): string {
  const starts = commandStarts(command);
  for (const [n, at] of starts.entries()) {
    const own = command.slice(at, starts[n + 1]).replace(/(?:&&|\|\||;)\s*$/, "").trim();
    if (own && !PREPARES.test(own)) return command.slice(at).trim().replace(AROUND, "").split("\n")[0].trim();
  }
  return command.trim().split("\n")[0];
}

const LOOKS: Readonly<Record<string, string>> = Object.fromEntries((["cat head tail sed less nl wc diff awk jq sort cut|Reading files", "ls find tree du df stat file|Looking at files",
  "grep rg ag|Searching the files", "curl wget|Fetching from the web", "sleep|Waiting a moment"]).flatMap(row => {
  const [programs, words] = row.split("|");
  return programs.split(" ").map(name => [name, words]);
}));
const RUNS_A_SCRIPT = /^(?:python3?(?:\.\d+)?|node|bash|sh|zsh|ruby|perl|php|npx|uvx)$/;
const HAS_PARTS = /^(?:cargo|git|npm|pnpm|yarn|bun|deno|uv|docker|podman|systemctl|kubectl|gh|go|make|just|apt|apt-get|pip3?|brew|dotnet|gradle)$/;
/** Words of the shell itself: what follows is a program of its own. */
const SHELL = /^(?:for|while|until|if|case|select|function|do|then|else)$/;
/** The program or script a command runs, by its name alone: never its options, addresses or text. */
function program(command: unknown): { name?: string; words?: string } {
  const line = typeof command === "string" ? commandWords(command) : "";
  // The first command of the line, without what stands in quotes.
  const own = line.slice(0, commandStarts(line)[1]).replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""');
  // An option that takes the next word with it: neither is a name.
  const words = own.replace(/\s(?:-[Cnf]|--(?:context|namespace|file|prefix|project-directory))\s+\S+/g, " ").trim().split(/\s+/);
  const first = basename(words[0]);
  if (!first || SHELL.test(first) || PREPARES.test(own.trim())) return {};
  if (Object.hasOwn(LOOKS, first)) {
    if (first === "sed" && /\s(?:-[A-Za-z]*i|--in-place)/.test(own)) return { words: "Editing a file" };
    return { words: LOOKS[first] === LOOKS.cat && /(?<![\d&])>>?\s*(?!&|\/dev\/null)\S/.test(own) ? "Writing a file" : LOOKS[first] };
  }
  const rest = words.slice(1);
  const at = rest.findIndex(w => !w.startsWith("-"));
  // Its text is the program itself.
  if (RUNS_A_SCRIPT.test(first) && rest.slice(0, at < 0 ? undefined : at).some(w => /^-[a-z]*[ce]$/.test(w))) return {};
  if (RUNS_A_SCRIPT.test(first) || (/^(?:uv|deno|bun)$/.test(first) && rest[at] === "run" && /\./.test(rest[at + 1] ?? ""))) {
    const script = basename(RUNS_A_SCRIPT.test(first) ? rest[at] : rest[at + 1]);
    return script && /\p{L}/u.test(script) ? { name: script } : {};
  }
  if (!HAS_PARTS.test(first)) return { name: first };
  const part = (w?: string) => w && /^[a-z][a-z0-9:-]{1,24}$/.test(w) ? [w] : [];
  // Only a package's own scripts have names: what another program is told to run is what it is given.
  const script = rest[at] === "run" && /^(?:npm|pnpm|yarn|bun)$/.test(first) ? part(rest[at + 1]) : [];
  return { name: [first, ...part(rest[at]), ...script].join(" ") };
}

/** The command behind a background task, for "Waiting for …". */
export function commandName(args: unknown): string | undefined {
  const o = argsObject(args);
  const about = described(o);
  return about ? `“${about}”` : runsTests(o?.command) ? "the tests" : program(o?.command).name;
}

/**
 * What a call is doing. Only names and words written for the person add to it: a file, a script, a
 * helper, the description of a command. Never a command's text, a search, an address or an ID.
 * `job` names the command behind a background task.
 */
export function liveToolLabel(rawName: string, args: unknown, preparing: boolean, job?: (id: string) => string | undefined): string | [verb: string, file: string] {
  const name = rawName.replace(/^mcp__tessera__/, "");
  const alias = Object.hasOwn(aliases, name) ? aliases[name as keyof typeof aliases] : undefined;
  const [kind, own] = (Object.hasOwn(OWN, name) ? OWN[name] : alias?.kind ?? name).split(":");
  if (name === "AskUserQuestion") return preparing ? "Writing a question" : "Asking you a question";
  if (/^Task(Get|List)$/.test(name)) return "Reading the plan";
  const phrase = Object.hasOwn(labels, kind) ? labels[kind] : undefined;
  if (preparing) return kind === "bash" ? "Writing a command" : phrase ?? "Choosing the next action";
  if (!phrase) {
    const title = toolTitle(rawName);
    return title ? `Using ${title}` : "Running an action";
  }
  const o = argsObject(args);
  if (kind === "read" || kind === "write" || kind === "edit") {
    const path = o?.path ?? o?.file_path ?? o?.filePath;
    if (kind === "read" && Array.isArray(o?.paths)) {
      const files = new Set([path, ...o.paths].filter(p => typeof p === "string" && p.trim()));
      if (files.size > 1) return `Reading ${files.size} files`;
      const file = basename(files.values().next().value);
      if (file) return ["Reading", file];
    }
    const file = basename(path);
    if (file) return [kind === "read" ? "Reading" : kind === "write" ? "Writing" : "Editing", file];
  }
  const action = own ?? (alias && "action" in alias ? alias.action : o?.action);
  if (kind === "bash" || (kind === "machines" && action === "run")) {
    const about = described(o), run = program(o?.command);
    const words = about || (runsTests(o?.command) ? "Running the tests" : run.name ? `Running ${run.name}` : run.words ?? "Running a command");
    const machine = kind === "machines" && called(o?.machine);
    if (machine) return `${words} on ${machine}`;
    if (about || kind === "bash") return words;
  }
  if (kind === "job") {
    const id = o?.id ?? o?.task_id ?? o?.shell_id ?? o?.bash_id;
    const what = typeof id === "string" ? job?.(id) : undefined;
    // What a described command does is what is going on, also while its end is waited for.
    if (what && action === "wait") return /^“.*”$/.test(what) ? what.slice(1, -1) : `Waiting for ${what}`;
    if (what && action === "output") return `Checking ${what}`;
    if (what && action === "kill") return `Stopping ${what}`;
  }
  // Waited for, a helper's whole work is this one call: it started long ago.
  if (kind === "agent") {
    const { args: start } = toolPresentation(name, args);
    const { tasks, wait } = (start ?? {}) as { tasks?: unknown; wait?: unknown };
    if (wait === true) {
      const names = Array.isArray(tasks) ? tasks.map(t => called((t as { name?: unknown } | null)?.name)) : [];
      return names.length === 1 && names[0] && names[0] !== "Helper" ? `Waiting for ${names[0]}` : names.length > 1 ? `Waiting for ${names.length} helpers` : "Waiting for a helper";
    }
  }
  if (kind === "agents" && typeof action === "string") {
    const who = called(o?.name);
    const verb = ({ message: "Messaging", report: "Reading the report of", stop: "Stopping", apply: "Applying the changes of", discard: "Discarding the changes of", approve: "Approving a request of", decline: "Declining a request of" } as Record<string, string | undefined>)[action];
    if (who && verb) return `${verb} ${who}`;
  }
  if (kind === "message_bot") {
    const who = called(o?.bot);
    if (who) return `${o?.wait === true ? "Waiting for" : "Asking"} ${who.replace(/^(?=[^@])/, "@")}`;
  }
  if (kind === "notify") {
    if (typeof o?.cancel === "number" && Number.isInteger(o.cancel) && o.cancel >= 0) return "Canceling a reminder";
    if (typeof o?.at === "string" && o.at.trim()) return "Setting a reminder";
  }
  if (kind === "memory" && o?.preview === true) return "Checking a change to saved details";
  if (kind === "recall" && o) {
    if (typeof o.artifact === "string") return "Reading an earlier result";
    const other = typeof o.session_id === "string";
    if (typeof o.query === "string") return `Searching ${other || o.scope === "all" ? "past chats" : "this chat"}`;
    return `Looking back in ${other ? "another chat" : "this chat"}`;
  }
  const verbs = Object.hasOwn(actions, kind) ? actions[kind] : undefined;
  if (verbs && typeof action === "string" && Object.hasOwn(verbs, action)) return onMachine(verbs[action], /^(machines|desktop)$/.test(kind) ? called(o?.machine) : undefined);
  return phrase;
}

/** "Reading a file on a device" by the name of the computer, where it is known. */
export const onMachine = (words: string, name?: string) => name ? `${words.replace(/ (?:on|of) (?:the desktop|a device)$/, "")} on ${name}` : words;

/** The same as one phrase, and the file in it. */
export function stepNamed(name: string, args: unknown, preparing = false, job?: (id: string) => string | undefined) {
  const words = liveToolLabel(name, args, preparing, job);
  return typeof words === "string" ? { verb: words } : { verb: words.join(" "), file: words[1] };
}

export function inputSize(bytes?: number) {
  // The stream reports only argument bytes. Match core's util::estimate_tokens,
  // not provider usage for the whole turn.
  if (!bytes || bytes < 0 || !Number.isFinite(bytes)) return undefined;
  const count = Math.ceil(bytes / 3.6);
  return `≈${fmtTokens(count)} ${count === 1 ? "token" : "tokens"}`;
}

/** Find a tool call's arguments in the stream or the persisted history. */
export function callArgs(s: SessionState, id: string): unknown {
  for (const p of s.streaming?.content ?? []) if (p && p.type === "tool_call" && p.id === id) return p.arguments;
  const n = s.entries.length;
  const entries = unwrap(s.entries);
  for (let i = n - 1; i >= 0 && i >= n - 40; i--) {
    const e = entries[i];
    if (e.kind !== "assistant") continue;
    for (const p of e.content) if (p.type === "tool_call" && p.id === id) return p.arguments;
  }
  return undefined;
}

/** Background tasks by ID, and the command each one is: it never changes, and is looked up once. */
const jobs = new WeakMap<object, Map<string, string>>();
/** What a background task of this chat is, from the call that started it. */
export function jobName(s: SessionState, id: string): string | undefined {
  const raw = unwrap(s);
  let known = jobs.get(raw);
  if (!known) jobs.set(raw, known = new Map());
  const was = known.get(id);
  if (was !== undefined) return was;
  const call = Object.keys(raw.results).find(c => (raw.results[c].details as { job_id?: unknown } | undefined)?.job_id === id && !/(^|__)job$/.test(raw.results[c].tool));
  if (!call) return;
  for (let i = raw.entries.length - 1; i >= 0; i--) {
    const e = raw.entries[i];
    if (e.kind !== "assistant") continue;
    for (const p of e.content) if (p.type === "tool_call" && p.id === call) {
      const name = commandName(p.arguments);
      if (name) known.set(id, name);
      return name;
    }
  }
}

/** The step that runs, by what it was asked to do. */
export const stepAt = (s: SessionState, step: { call_id: string; name: string }) => stepNamed(step.name, callArgs(s, step.call_id), false, id => jobName(s, id));

/**
 * Since when the agent has been at this turn: as the server says it, so that the line counts as the lists do. An older
 * one doesn't: then since this page saw it begin, or since its message where that is older.
 */
export function turnSince(s: SessionState): number | null {
  if (s.info.now?.since) return s.info.now.since;
  // Tracked: the turn's first entry changes the line. What came before stays as it is.
  let i = s.entries.length;
  const entries = unwrap(s.entries);
  let start: Entry | undefined;
  while (--i >= 0) {
    const e = entries[i];
    if (e.kind !== "assistant" && e.kind !== "tool_result" && e.kind !== "user") continue;
    // A reply without calls ended the agent's run: a report or a note woke it after that.
    if (e.kind === "assistant" && e.stop !== "tool_use") break;
    start = e;
    if (startsTurn(e)) break;
  }
  const since = s.turnStart && start ? Math.min(s.turnStart, start.ts) : s.turnStart;
  // The clock stood still while an approval or a question was open.
  return since && since + (s.info.waited_ms ?? 0);
}
