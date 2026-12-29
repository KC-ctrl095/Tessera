import { loadText, type ViewFile } from "./fileOpen";
import { humanBytes } from "./images";
import { NOTE_MAX, openNote, rememberNote } from "./notes";
import { api } from "./store";
import { toastError } from "./ui";
import { fileDestination } from "./workspace";

const LANG: Record<string, string> = { py: "python", rs: "rust", ts: "ts", tsx: "tsx", js: "js", mjs: "js", sh: "sh", yml: "yaml", md: "markdown", kt: "kotlin", rb: "ruby" };

/** A note made from a text file: Markdown as it is, anything else as a code block. */
export async function saveAsNote(f: ViewFile, text?: string, check = fileDestination()): Promise<void> {
  try {
    const t = text ?? (await loadText(f, check));
    const ext = /\.([a-z0-9]{1,8})$/i.exec(f.name)?.[1]?.toLowerCase() ?? "";
    let content = t;
    if (!/^(md|markdown)$/.test(ext) && !/^text\/markdown/.test(f.mime ?? "")) {
      const longest = Math.max(2, ...(t.match(/`+/g) ?? []).map((r) => r.length));
      const fence = "`".repeat(longest + 1);
      content = `${fence}${ext === "txt" || ext === "log" ? "" : (LANG[ext] ?? ext)}\n${t.replace(/\n$/, "")}\n${fence}\n`;
    }
    if (new TextEncoder().encode(content).length > NOTE_MAX) throw new Error(`Notes hold up to ${humanBytes(NOTE_MAX)}; this file is bigger.`);
    const note = await api.saveNote({ id: null, title: f.name.replace(/\.(md|markdown|txt)$/i, "").slice(0, 120) || "File", content, base_version: null, session_id: f.sessionId ?? null }, check);
    check();
    rememberNote(note);
    openNote(note.id);
  } catch (e) {
    toastError(e, "Couldn't make a note of it");
  }
}
