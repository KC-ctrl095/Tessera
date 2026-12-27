// The work of a turn in a person's words: one step ("Read order.ts", "Check the links on all pages"),
// and the short name of a plan's step or goal. Loaded with the turn's own part, never at the start.
import type { IconName } from "../components/icons";
import { OWN, commandWords, described, liveToolLabel, onMachine, runsTests, toolTitle } from "./liveToolLabel";
import { argsObject, toolMeta, toolPresentation } from "./tools";
import { truncate } from "./util";

export interface StepWords {
  icon: IconName;
  /** What it does or did, quiet; what follows is what it did it to. Empty where that says it all. */
  verb: string;
  what: string;
  /** A command as it was typed, not words. */
  code?: boolean;
  /** The computer it ran on, when it is not the server. */
  where?: string;
}

type Args = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const quoted = (v: unknown) => (str(v) ? `“${truncate(str(v).split("\n")[0], 90)}”` : "");
/** A path by its last part, or as it is where that says nothing ("src/"). */
const file = (v: unknown) => str(v).replace(/[/\\]+$/, "").split(/[/\\]/).at(-1) || str(v);
/** " in src", and nothing for the project's own folder: everything is in there. */
const within = (v: unknown) => /^\.?[/\\]*$/.test(str(v)) ? "" : file(v);
/** What a password or key is for, as its agent named it: "Login of the weather station" is asked for as "the login of the …". */
const secret = (v: unknown) => {
  const name = str(v).replace(/[.:]$/, "");
  return /^(?:login|password|passcode|pin|key|token|api key|access)\b/i.test(name) ? `the ${/^[A-Z][a-z]/.test(name) ? name[0].toLowerCase() + name.slice(1) : name}` : quoted(name);
};
/** An address by its host and path: nothing of a sign-in in it (a browser reads `\\` as `/`), and no name for one that holds the page itself. */
const site = (v: unknown) => /^(?:data|blob|javascript|about):/i.test(str(v)) ? ""
  : str(v).replace(/^[a-z][a-z\d+.-]*:\/\//i, "").replace(/^[^/\\?#]*@/, "").replace(/^www\./i, "").replace(/[?#].*$/, "").replace(/\/$/, "");

function files(o: Args): string {
  const all = [...new Set([o.path, o.notebook_path, ...(Array.isArray(o.paths) ? o.paths : [])].map(str).filter(Boolean))];
  return all.length > 3 ? `${all.slice(0, 2).map(file).join(", ")} and ${all.length - 2} more` : all.map(file).join(", ");
}

/** What a chat waits for, as its own line has it (`awaited` in crates/core/src/tools/bash.rs). */
const awaited = (v: unknown) => str(v).replace(/^(?:wait(?:ing)? )?for /i, "").replace(/^(?:The|An?|My|Your|Our|Its|This|That|All|Both)\b/, s => s.toLowerCase()).replace(/[.…]+$/, "");

/** While it runs, and once it has: the words before what it is about. */
const VERBS: Readonly<Record<string, readonly [now: string, done: string, what: (o: Args) => string]>> = {
  read: ["Reading", "Read", files],
  write: ["Writing", "Wrote", files],
  edit: ["Editing", "Edited", files],
  grep: ["Searching for", "Searched for", o => quoted(o.pattern) + (within(o.path) && ` in ${within(o.path)}`)],
  glob: ["Looking for", "Looked for", o => str(o.pattern) + (within(o.path) && ` in ${within(o.path)}`)],
  list: ["Looking in", "Looked in", o => within(o.path)],
  web_search: ["Searching the web for", "Searched the web for", o => quoted(o.query)],
  web_fetch: ["Reading", "Read", o => site(o.url)],
  recall: ["Searching past chats for", "Searched past chats for", o => quoted(o.query)],
  "recall:here": ["Searching this chat for", "Searched this chat for", o => quoted(o.query)],
  skill: ["Reading the instructions for", "Read the instructions for", o => str(o.name ?? o.skill)],
  "skill_manage:create": ["Saving the instructions for", "Saved the instructions for", o => str(o.name)],
  "skill_manage:update": ["Changing the instructions for", "Changed the instructions for", o => str(o.name)],
  "skill_manage:write_file": ["Adding to the instructions for", "Added to the instructions for", o => str(o.name)],
  "skill_manage:delete": ["Removing the instructions for", "Removed the instructions for", o => str(o.name)],
  docs: ["Looking up", "Looked up", o => str(o.topic) || quoted(o.query)],
  message_bot: ["Asking", "Asked", o => str(o.bot ?? o.to ?? o.handle).replace(/^(?=[^@])/, "@")],
  save_secret: ["Asking for", "Asked for", o => secret(o.description)],
  share_file: ["Sharing", "Shared", o => str(o.name) || file(o.path)],
  "job:wait": ["Waiting for", "Waited for", o => str(o.job)],
  "job:output": ["Checking", "Checked", o => str(o.job)],
  "job:kill": ["Stopping", "Stopped", o => str(o.job)],
  "job:wake": ["Setting up the wait for", "Waits for", o => awaited(o.for) || (o.when === "after" ? "" : o.when === "file" ? "a file" : str(o.job) || "a running task")],
  "agents:message": ["Messaging", "Messaged", o => str(o.name)],
  "agents:report": ["Reading the report of", "Read the report of", o => str(o.name)],
  "agents:stop": ["Stopping", "Stopped", o => str(o.name)],
  "agents:apply": ["Applying the changes of", "Applied the changes of", o => str(o.name)],
  "agents:discard": ["Discarding the changes of", "Discarded the changes of", o => str(o.name)],
  "agents:approve": ["Approving a request of", "Approved a request of", o => str(o.name)],
  "agents:decline": ["Declining a request of", "Declined a request of", o => str(o.name)],
  "lsp:rename": ["Renaming", "Renamed", o => str(o.symbol) && str(o.new_name) && `${str(o.symbol)} to ${str(o.new_name)}`],
  "schedule:create": ["Scheduling", "Scheduled", o => quoted(o.name || o.message)],
  "desktop:key": ["Pressing", "Pressed", o => str(o.keys)],
  "machines:read": ["Reading", "Read", files],
  "machines:write": ["Writing", "Wrote", files],
  "machines:edit": ["Editing", "Edited", files],
  "machines:ls": ["Looking in", "Looked in", o => within(o.path)],
  "note:create": ["Writing", "Wrote", o => str(o.title)],
  "browser:open": ["Opening", "Opened", o => site(o.url)],
  "browser:navigate": ["Opening", "Opened", o => site(o.url)],
  "browser:click": ["Clicking", "Clicked", o => quoted(o.text)],
  "browser:select": ["Choosing", "Chose", o => quoted(o.text)],
  "browser:press": ["Pressing", "Pressed", o => str(o.key)],
  "browser:wait": ["Waiting for", "Waited for", o => quoted(o.text)],
  "browser:upload": ["Uploading", "Uploaded", o => files({ paths: o.files })],
  "browser:show": ["Showing you the page:", "Showed you the page:", o => str(o.reason)],
  "browser:needs_user": ["Needs you:", "Asked you:", o => str(o.reason)],
};

/** A browser step names what it acts on by a number. Its tool's answer says which button or field that was. */
function acted(said: string, submit: boolean): StepWords | undefined {
  const m = /^(Clicked|Typed|Selected) (?:("[^"\n]*"|[^"\n]*?) (into|in) )?[\w-]+ "([^"\n]+)"/.exec(said);
  if (!m) return;
  const put = m[2] ? `${m[2].replace(/^"(.*)"$/, "“$1”")} ${m[3]} ` : "";
  return { icon: "globe", verb: m[1] === "Selected" ? "Chose" : m[1], what: `${put}${quoted(m[4])}${submit ? " and pressed Enter" : ""}` };
}

/** What is done and says it all, or whose object is not known. */
const DONE: Readonly<Record<string, string>> = {
  read: "Read a file", write: "Wrote a file", edit: "Edited a file", bash: "Ran a command", grep: "Searched the files",
  glob: "Looked for files", list: "Listed a folder", machines: "Used another computer", "machines:run": "Ran a command",
  "machines:list": "Checked the connected computers", "machines:screenshot": "Looked at the screen of a device", "machines:ls": "Listed a folder on a device",
  "machines:read": "Read a file on a device", "machines:write": "Wrote a file on a device", "machines:edit": "Edited a file on a device", web_search: "Searched the web",
  web_fetch: "Read a web page", browser: "Used the browser", "browser:open": "Opened a web page", "browser:navigate": "Opened a web page",
  "browser:back": "Went back a page", "browser:forward": "Went forward a page", "browser:reload": "Loaded the page again",
  "browser:snapshot": "Read the page", "browser:screenshot": "Looked at the page", "browser:show": "Showed you the page",
  "browser:tabs": "Checked the open tabs", "browser:close": "Closed a tab", "browser:wait": "Waited for the page", "browser:scroll": "Scrolled the page",
  "browser:click": "Clicked on the page", "browser:type": "Typed on the page", "browser:select": "Chose an option", "browser:press": "Pressed a key",
  "browser:upload": "Uploaded a file", "browser:dialog": "Answered a browser prompt", "browser:needs_user": "Handed the browser over to you",
  desktop: "Used the desktop", "desktop:screens": "Checked the screens", "desktop:screenshot": "Looked at the screen", "desktop:click": "Clicked on the desktop",
  "desktop:move": "Moved the pointer", "desktop:drag": "Dragged on the desktop", "desktop:scroll": "Scrolled on the desktop", "desktop:type": "Typed on the desktop",
  "desktop:key": "Pressed a key", agent: "Started a helper",
  agents: "Checked on the helpers", "agents:apply": "Applied a helper’s changes", "agents:discard": "Discarded a helper’s changes",
  "agents:mark": "Noted a helper’s changes as merged", "agents:approve": "Approved a helper’s request", "agents:decline": "Declined a helper’s request",
  "agents:types": "Listed the helper types", "agents:define": "Saved a helper type",
  "agents:message": "Messaged a helper", "agents:report": "Read a helper’s report", "agents:stop": "Stopped the helpers", message_bot: "Asked another bot",
  lsp: "Checked the code", "lsp:rename": "Renamed a name in the code", recall: "Looked something up in past chats",
  "recall:artifact": "Read an earlier result", "recall:back": "Looked back in this chat", "recall:other": "Looked back in another chat", job: "Checked on running tasks",
  "job:wait": "Waited for a running task", "job:kill": "Stopped a running task", "job:wake": "Set a time to go on",
  skill: "Read instructions", skill_manage: "Changed instructions", "skill_manage:create": "Saved instructions", "skill_manage:delete": "Removed instructions",
  docs: "Looked up help", memory: "Checked saved details", "memory:preview": "Checked a change to saved details",
  "memory:add": "Saved a detail", "memory:replace": "Updated a saved detail", "memory:remove": "Removed a saved detail",
  note: "Checked the notes", "note:read": "Read a note", "note:create": "Wrote a note", "note:edit": "Edited a note", "note:update": "Edited a note",
  "note:image": "Added a picture to a note", whiteboard: "Checked a visual", "whiteboard:show": "Drew a visual",
  "whiteboard:read": "Read a visual", "whiteboard:look": "Looked at a visual", "whiteboard:list": "Listed the visuals",
  "whiteboard:ask": "Asked you a question", "whiteboard:delete": "Removed a visual", schedule: "Checked the schedule",
  "schedule:create": "Scheduled a task", "schedule:update": "Changed a scheduled task", "schedule:delete": "Removed a scheduled task",
  "schedule:end": "Ended a scheduled task", notify: "Sent a notification", "notify:at": "Set a reminder", "notify:cancel": "Canceled a reminder", share_file: "Shared a file",
  save_secret: "Asked for a password or key", "save_secret:list": "Checked the saved passwords and keys",
  settings: "Checked the settings", "settings:set": "Changed a setting", task: "Updated the plan", tools: "Looked for tools",
};

/** What a call does, where its `action` alone doesn't say it. */
function doing(kind: string, o: Args): string {
  if (kind === "notify") return o.cancel != null ? "cancel" : str(o.at) && "at";
  if (kind === "memory" && o.preview === true) return "preview";
  if (kind !== "recall") return str(o.action);
  if (str(o.artifact)) return "artifact";
  const other = !!str(o.session_id);
  return str(o.query) ? (other || o.scope === "all" ? "" : "here") : other ? "other" : "back";
}

/** What did not work out, by what it was going to do: "Reading" is "Couldn’t read". */
function tried(now: string): string {
  const [first, ...rest] = now.split(" ");
  let stem = first.toLowerCase().replace(/ing$/, "");
  if (/(?:writ|sav|chang|remov|shar|messag|approv|declin|renam|schedul|choos|tak|updat|captur|clos|typ|not|mov|creat|us)$/.test(stem)) stem += "e";
  else if (/([gnpt])\1$/.test(stem)) stem = stem.slice(0, -1);
  return [`Couldn’t ${stem}`, ...rest].join(" ");
}

/** The most a row holds of one thing: what is longer is in the step itself. */
const MOST = 160;

/**
 * One step in words. `job` names the command behind a background task's ID, `said` is what the step's tool answered,
 * `failed` that it did not do it. A command is told by the description its agent gave it, else as it was typed: how
 * that ended stands behind it.
 */
export function stepWords(rawName: string, args: unknown, running: boolean, job?: (id: string) => string | undefined, said = "", failed = false): StepWords {
  const words = told(rawName, args, running, job, said, failed);
  return { ...words, what: truncate(words.what, MOST), where: words.where && truncate(words.where, 40) };
}

function told(rawName: string, args: unknown, running: boolean, job: ((id: string) => string | undefined) | undefined, said: string, failed: boolean): StepWords {
  const shown = toolPresentation(rawName, args);
  const kind = Object.hasOwn(OWN, shown.kind) ? OWN[shown.kind] : shown.kind;
  const o: Args = { ...argsObject(shown.args) };
  const action = doing(kind, o);
  const icon = kind === "job" ? "clock" : toolMeta(kind).icon;
  const where = /^(machines|desktop)$/.test(kind) ? str(o.machine) || undefined : undefined;
  if (kind === "bash" || (kind === "machines" && action === "run")) {
    const about = described(o);
    const typed = commandWords(str(o.command));
    if (about) return { icon, verb: "", what: about, where };
    if (runsTests(o.command)) return { icon, verb: running ? "Running the tests" : "Ran the tests", what: "", where };
    return typed ? { icon, verb: "", what: typed, code: true, where } : { icon, verb: running ? "Running a command" : "Ran a command", what: "", where };
  }
  const on = kind === "browser" && !running && acted(said, o.submit === true);
  if (on) return on;
  if (kind === "agent") {
    // Their cards stand right under this row, each with its name.
    const n = Array.isArray(o.tasks) ? o.tasks.length : 1;
    return { icon, verb: `${failed ? tried("Starting") : running ? "Starting" : "Started"} ${n > 1 ? `${n} helpers` : "a helper"}`, what: "" };
  }
  if (kind === "job") o.job = job?.(str(o.id ?? o.bash_id));
  const precise = kind.includes(":") ? kind : `${kind}:${action}`;
  const words = Object.hasOwn(VERBS, precise) ? VERBS[precise] : Object.hasOwn(VERBS, kind) ? VERBS[kind] : undefined;
  const what = words?.[2](o);
  // Nothing was written: the file was like that already (tools/files.rs, tools/patch.rs).
  if (!running && /^No change: /.test(said)) return { icon, verb: what ? "No change to" : "No change", what: what ?? "", where };
  if (what) return { icon, verb: failed ? tried(words![0]) : words![running ? 0 : 1], what, where };
  const done = Object.hasOwn(DONE, precise) ? DONE[precise] : Object.hasOwn(DONE, kind) ? DONE[kind] : undefined;
  if (done) {
    const now = () => [liveToolLabel(rawName, args, false)].flat().join(" ");
    const verb = failed ? tried(now()) : running ? now() : done;
    const tail = ` on ${where}`;
    return { icon, verb: where ? (verb.endsWith(tail) ? verb : onMachine(verb, where)).slice(0, -tail.length) : verb, what: "", where };
  }
  // An add-on's tool: whose it is, and which of its tools.
  const owner = toolTitle(rawName);
  const own = /^mcp__.+?__(.+)$/.exec(rawName)?.[1].replace(/[_-]+/g, " ").trim();
  return owner ? { icon, verb: failed ? tried("Using") : running ? "Using" : "Used", what: owner + (own && own !== owner ? `, ${own}` : "") } : { icon, verb: failed ? tried("Running an action") : running ? "Running an action" : "Took another step", what: "" };
}

/** Formatting taken away, on one line: for the places that show a few words of a longer text. */
export function plainWords(text: string): string {
  return text.replace(/```[\s\S]*?(```|$)/g, " ").replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\*\*|__|`|^\s*(?:#{1,6}|>|[-*])\s+/gm, "").replace(/\s+/g, " ").trim();
}

/** The least a name may keep: "FIRST: new index page (…)" is not called "FIRST". */
const NAME = 12;
/**
 * The name of a step or goal an agent wrote for itself: up to the first bracket, colon, dash or full
 * stop. "Read, sort, label the books; second look; …" is "Read, sort, label the books".
 */
export function headline(text: string): string {
  const line = plainWords(text.trim().split(/\r?\n/)[0] ?? "") || plainWords(text);
  const cut = /\s?[(\[]|[:;]\s|\s[–—-]\s|[.!?]\s+(?=\p{Lu})/gu;
  for (let m; (m = cut.exec(line)); ) if (m.index >= NAME) return line.slice(0, m.index).trim();
  return line.replace(/[.:;]$/, "");
}
