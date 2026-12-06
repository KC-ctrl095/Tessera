import { argsObject } from "./tools";
import aliases from "./tool-presentation.json";

// Two complete phrases, not a phase prefixed to a verb. Never show partial arguments.
const labels: Readonly<Record<string, readonly [string, string]>> = {
  read: ["Preparing to read", "Reading files"],
  write: ["Preparing to write", "Writing a file"],
  edit: ["Preparing an edit", "Editing a file"],
  bash: ["Preparing a command", "Running a command"],
  grep: ["Preparing a search", "Searching file contents"],
  glob: ["Preparing a search", "Finding files"],
  job: ["Preparing a job action", "Checking a background job"],
  web_search: ["Preparing a web search", "Searching the web"],
  web_fetch: ["Preparing to read a page", "Reading a web page"],
  browser: ["Preparing a browser action", "Working in the browser"],
  task: ["Preparing a plan update", "Updating the plan"],
  tools: ["Preparing to load tools", "Loading more tools"],
  memory: ["Preparing a memory update", "Updating memory"],
  recall: ["Preparing to look back", "Searching past chats"],
  skill: ["Preparing to read a skill", "Reading a skill"],
  skill_manage: ["Preparing a skill update", "Managing skills"],
  agent: ["Preparing to delegate", "Starting a helper"],
  agents: ["Preparing a helper action", "Managing helpers"],
  schedule: ["Preparing a schedule action", "Managing scheduled jobs"],
  message_bot: ["Preparing a message", "Waiting for another bot"],
  whiteboard: ["Preparing a board action", "Working on a board"],
  note: ["Preparing a note action", "Working with notes"],
  notify: ["Preparing a notification", "Managing notifications"],
  share_file: ["Preparing to share a file", "Sharing a file"],
  docs: ["Preparing to look up help", "Looking up help"],
  save_secret: ["Preparing a secure entry", "Handling a secure entry"],
  settings: ["Preparing a settings action", "Working with settings"],
  machines: ["Preparing a machine action", "Working with a machine"],
  desktop: ["Preparing a desktop action", "Working on the desktop"],
  lsp: ["Preparing to check code", "Checking code"],
};

const basename = (v: unknown) => typeof v === "string" && v.trim().split(/[/\\]/).at(-1)?.match(/^[\p{L}\p{N}_. -]{1,32}$/u)?.[0].trim();

/** Only allowlisted details add context: no command, query, URL, or arbitrary argument excerpts. */
export function liveToolLabel(rawName: string, args: unknown, preparing: boolean): string {
  const name = rawName.replace(/^mcp__tessera__/, "");
  const alias = Object.hasOwn(aliases, name) ? aliases[name as keyof typeof aliases] : undefined;
  const kind = name === "bash_readonly" ? "bash" : alias?.kind ?? name;
  if (name === "AskUserQuestion") return preparing ? "Preparing a question" : "Asking you a question";
  if (/^Task(Get|List)$/.test(name)) return preparing ? "Preparing to read the plan" : "Reading the plan";
  const pair = Object.hasOwn(labels, kind) ? labels[kind] : undefined;
  if (preparing) return pair?.[0] ?? "Preparing a step";
  if (!pair) return "Running another step";
  const o = argsObject(args);
  if (kind === "read" || kind === "write" || kind === "edit") {
    const path = o?.path ?? o?.file_path ?? o?.filePath;
    if (kind === "read" && Array.isArray(o?.paths)) {
      const files = new Set([path, ...o.paths].filter(p => typeof p === "string" && p.trim()));
      if (files.size > 1) return `Reading ${files.size} files`;
      const file = basename(files.values().next().value);
      if (file) return `Reading ${file}`;
    }
    const file = basename(path);
    if (file) return `${kind === "read" ? "Reading" : kind === "write" ? "Writing" : "Editing"} ${file}`;
  }
  if (kind === "bash" && typeof o?.command === "string" && /^(?:(?:cargo|npm|pnpm|yarn|go|bun) test|pytest|python3? -m pytest)\s*$/.test(o.command.trim())) return "Running the tests";
  if (kind === "job" && (o?.action === "kill" || (alias && "action" in alias && alias.action === "kill"))) return "Stopping a background job";
  if (kind === "agents" && o?.action === "start") return "Starting a helper";
  return pair[1];
}
