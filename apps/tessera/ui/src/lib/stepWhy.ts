// Why a step didn't work out, for the person who reads it. What the agent was told stands below, word for word: that is
// written for the agent (crates/core/src/tools), and nothing of it changes here. What isn't known says nothing.
import type { SessionInfo } from "../proto/SessionInfo";
import { botById, plainText, state, type SessionState, type ToolResultEntry } from "./store";
import { argsObject, detailsExitCode, NO_TOOL, toolPresentation } from "./tools";

/** What somebody may not do who hasn't got the tool for it. */
const USES: readonly (readonly [RegExp, string])[] = [
  [/^(bash|job)$/, "run commands"],
  [/^(read|grep|glob|list|lsp)$/, "read files"],
  [/^(write|edit)$/, "change files"],
  [/^web_/, "use the web"],
  [/^browser$/, "use the browser"],
  [/^(machines|desktop)$/, "use other computers"],
  [/^agents?$/, "start helpers"],
  [/^message_bot$/, "ask other bots"],
  [/^share_file$/, "share files"],
  [/^note$/, "use your notes"],
  [/^schedule$/, "schedule anything"],
];

/** So it was when the step was tried; the chat may be set to something else by now. */
const readOnly = (info: SessionInfo) => `This chat ${info.permission === "read_only" ? "is" : "was"} set to Read-only.`;

function mayNot(kind: string, info: SessionInfo, text: string): string {
  const use = USES.find(([tool]) => tool.test(kind))?.[1];
  if (info.private) return /files|commands|computers/.test(use ?? "") ? "A private chat has no files and no commands." : "A private chat can only use the web.";
  const who = info.kind === "subagent" ? "This helper" : info.bot_id ? botById(info.bot_id)?.name ?? "This bot" : info.kind === "channel" ? "This bot" : "";
  if (who) return `${who} may not ${use ?? "do that"}.`;
  // The tools it had then are named there, and only Read-only takes a chat's commands away (tools/mod.rs `available`).
  const had = /tools(?: here)?: (.*)/.exec(text)?.[1].split(/[,.\s]+/) ?? [];
  if (/^(bash|write|edit|mcp__.*)$/.test(kind) && had.includes("read") && !had.includes("bash")) return readOnly(info);
  return use ? "" : "The agent tried something Tessera doesn’t have.";
}

/** A command was to add or remove a name right in the home folder: it may change only what is in the folders there. */
function atHome(text: string, command: string, cwd: string): boolean {
  const home = state.server?.home, at = /['‘"]([^'’"\n]+)['’"]: Read-only|([^\s:'"]+): Read-only|(?:EROFS|Errno 30)[^'"\n]*['"]([^'"\n]+)/.exec(text);
  const path = at?.[1] ?? at?.[2] ?? at?.[3];
  // (Gone to another folder first: which one is not told.)
  if (!home || !path || /(^|[\s;&(])cd\s/.test(command)) return false;
  return (path.startsWith("/") ? path : `${cwd}/${path}`).replace(/\/(?:\.\/)+/g, "/").replace(/\/+$/, "").replace(/\/[^/]*$/, "") === home;
}

/** For tools that are no command, by what they answered. `file`: what it was about, named as the person knows it. */
const WHY: readonly (readonly [RegExp, string | ((file: string) => string)])[] = [
  [/No such file or directory|cannot find the (?:file|path)/i, (file) => file && `${file} isn’t there.`],
  [/Is a directory/i, (file) => file && `${file} is a folder, not a file.`],
  [/Permission denied|Access is denied/i, (file) => file && `Tessera may not open ${file}.`],
  [/not UTF-8 text/, (file) => file && `${file} isn’t a text file.`],
  [/`old` text not found|(?:aren't|isn't) in the file/, "The lines to change weren’t found in the file."],
  [/matches \d+ places/, "The lines to change stand there more than once."],
  [/holds saved secrets|credentials are never shared/, "It holds a password or key, and those are never shared."],
  [/^The user leaves what they type in the chat/, "“Keep passwords and keys out of chats” is turned off in Settings."],
  [/^Private chats don't keep secrets/, "A private chat keeps no passwords and no keys."],
  [/^Chats may not hand work to bots/, "Handing work to bots is turned off in Settings."],
  [/Sign-in needed/, "The page wants a sign-in."],
  [/This site (?:blocks|refused|rate-limited|returned a verification)/, "The site doesn’t let the agent read it now."],
  [/^Fetch failed/, "The page couldn’t be reached."],
  [/^Search failed/, "The web search didn’t answer."],
];

const nameOf = (path: unknown) => typeof path === "string" && path.trim() ? `“${path.trim().replace(/[/\\]+$/, "").split(/[/\\]/).at(-1)}”` : "";

/** One sentence, or nothing. */
export function whyNot(v: { name: string; args: unknown; result?: ToolResultEntry }, s: SessionState): string | undefined {
  // (Nobody reads on in a longer line, and the patterns below would take minutes for it.)
  const text = v.result ? plainText(v.result.content).trim().replace(/.{2000,}/g, (line) => line.slice(0, 2000)) : "";
  const { kind, args } = toolPresentation(v.name, v.args), o = argsObject(args) ?? {};
  if (NO_TOOL.test(text)) return mayNot(kind, s.info, text) || undefined;
  const away = kind === "machines";
  if (/^bash$/i.test(kind) || (away && o.action === "run")) {
    if (/Read-only file system|EROFS/.test(text)) return !away && atHome(text, String(o.command ?? ""), typeof o.cwd === "string" ? o.cwd : s.info.cwd)
      ? "Commands can’t add or remove things right in your home folder." : "Commands can’t change anything there.";
    const missing = detailsExitCode(v.result?.details) === 127 && /([^\s:'"`]+): (?:command )?not found/.exec(text)?.[1];
    return missing ? `“${missing}” isn’t installed ${away ? "there" : "here"}.` : undefined;
  }
  if (/^This chat is read-only/.test(text)) return readOnly(s.info);
  const off = /(?:^|: )([^:]+) is offline right now/.exec(text)?.[1];
  if (off) return `${off} is offline.`;
  const why = WHY.find(([said]) => said.test(text))?.[1];
  return (typeof why === "function" ? why(nameOf(/Cannot (?:read|list|write) (.+?): /.exec(text)?.[1] ?? o.path)) : why) || undefined;
}
