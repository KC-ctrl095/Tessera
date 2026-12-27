// Whiteboards: what an agent shows the user in a tile of its own. Their
// content is untrusted: HTML only ever runs in a sandboxed frame on another
// origin (the app's board protocol, or the server's board page for the web
// UI), web pages are framed without access to the app, and nothing from a
// frame is read or trusted by the app, except the height an inline visual
// reports, checked and capped (lib/visuals.ts).
// Asks (a signature, a choice…) are answered through the app's own UI.
import type { AskAnswer } from "../proto/AskAnswer";
import type { Whiteboard } from "../proto/Whiteboard";
import { produce, unwrap } from "solid-js/store";
import { backend, webAccess } from "./backend";
import { checkBoardUrl } from "./boardUrls";
import { boardFrameUrl, boardLocalUrl, pinFrames } from "./boardFrames";
import { webPageSrc } from "./webVisual";
import { resolvedTheme } from "./prefs";
import { api, botById, ensureBoardContent, setState, state, type ToolResultEntry } from "./store";
import { askedOf } from "./asked";
import { mention } from "./mention";
import { captureTile } from "./snapshot";
import { confirmDialog, toast, toastError } from "./ui";
import { isTauri, openExternal } from "./util";
import { focusComposer, focusPane, openBoard, openSession, paneShowing, paneShowingBoard, stageAttachments, workspace } from "./workspace";

/** "you", "Nova", "a subagent" or "the agent": who put this board up. */
export function shownBy(b: Whiteboard): string {
  if (b.by_user) return "you";
  const info = state.sessions[b.session_id]?.info;
  if (info?.kind === "subagent") {
    const parent = info.parent_id ? state.sessions[info.parent_id]?.info : undefined;
    const bot = botById(parent?.bot_id);
    return bot ? `${bot.name}'s subagent` : "a subagent";
  }
  const bot = info?.kind === "chat" ? botById(info.bot_id) : undefined;
  return bot?.name ?? "the agent";
}

/** The chat a board belongs with (subagents' boards go with their parent). */
export function boardChat(b: Whiteboard): string {
  const info = state.sessions[b.session_id]?.info;
  return info?.kind === "subagent" && info.parent_id ? info.parent_id : b.session_id;
}

const withQuery = (url: string, params: Record<string, string>) => {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
};

/**
 * Where an HTML board's frame loads from: the app's separate board origin
 * (Tauri), or the server's board page (web UI, same server). Never srcdoc:
 * that would inherit the app's origin and policy. `look` adds how it is
 * drawn (inline in the chat, the app's colours: see lib/visuals.ts).
 */
export async function htmlFrameSrc(b: Whiteboard, look?: Record<string, string>): Promise<string> {
  const theme = resolvedTheme();
  if (isTauri) {
    const url = await boardFrameUrl(b.id, b.version);
    if (!url) throw new Error("This version of the app can't show visual whiteboards yet. Update Tessera to see it.");
    if (look) return withQuery(url, { ...look, theme });
    return theme === "light" ? withQuery(url, { theme: "light" }) : url;
  }
  // Board pages come only from the server's own computer, unencrypted: through
  // a remote address they'd leave Tessera's encryption, so this app hands them over.
  if (webAccess) {
    // A large page stays off the live stream until it is wanted (`content_ref`): a 3D model always is.
    await ensureBoardContent(b.id);
    const { content } = state.boards[b.id] ?? b;
    return webPageSrc(content.type === "html" ? content.html : "", { ...look, theme });
  }
  const { path } = await api.boardLink(b.id);
  const base = backend.sameOrigin ? location.origin : state.conn.endpoint ?? location.origin;
  // The version keeps a stale copy from being shown after an update.
  const url = withQuery(new URL(path, base).toString(), { ...look, theme, v: String(b.version) });
  pinFrames(url);
  return url;
}

/** Where a `local` board's web app loads from: this device's proxy (app) or the server's machine (web UI). */
export async function localFrameSrc(b: Whiteboard, external = false): Promise<string> {
  if (b.content.type !== "local") throw new Error("not a web app");
  if (webAccess) throw new Error("Web apps from the server show in the Tessera app, not in a web browser.");
  if (isTauri) {
    const url = await boardLocalUrl(b.id, external);
    if (!url) throw new Error("This version of the app can't show web apps from the server yet. Update Tessera to see it.");
    return url; // keep its query: the token authorises the proxy
  }
  return `http://127.0.0.1:${b.content.port}${b.content.path.startsWith("/") ? b.content.path : "/" + b.content.path}`;
}

/** Whether a board has something to open in the browser (web pages and web apps). */
export function hasExternal(b: Whiteboard): boolean {
  return (b.content.type === "url" && checkBoardUrl(b.content.url).ok) || b.content.type === "local";
}

/** "Open in browser": the page, or the web app (through this device's proxy in the app). */
export async function openBoardExternally(b: Whiteboard): Promise<void> {
  try {
    if (b.content.type === "url" && checkBoardUrl(b.content.url).ok) return void (await openExternal(b.content.url));
    if (b.content.type === "local") return void (await openExternal(await localFrameSrc(b, true)));
  } catch (e) {
    toastError(e, "Could not open it");
  }
}

/** A short label for an answer, shown under its page for a moment. */
export function answerLabel(b: Whiteboard, a: AskAnswer): string {
  const input = b.ask?.input;
  const said = (indexes: number[]) => `Chose ${indexes.map((i) => `“${(input?.type === "choice" && input.options[i]) || "?"}”`).join(", ")}`;
  switch (a.type) {
    case "signature":
      return "Signed";
    case "cancel":
      return "Skipped";
    case "confirm":
      // A web view handed over (`needs_user`): done there, or not.
      if (b.content.type === "url" || b.content.type === "local") return a.yes ? "Done" : "Couldn't do it";
      return a.yes ? "Answered yes" : "Answered no";
    case "choice":
      return said([a.index]);
    case "choices":
      return said(a.indexes);
    case "text":
      return "Answered";
  }
}

/** The question was over when an answer to it came, mostly by one from another device: what the chat goes on with. */
function over(session: string, { prompt, input }: NonNullable<Whiteboard["ask"]>, seq: number) {
  const options = input.type === "choice" ? input.options : [];
  const e = state.sessions[session]?.entries.findLast((e): e is ToolResultEntry => e.kind === "tool_result" && e.seq > seq && /(?:board|browser|AskUserQuestion)$/.test(e.tool));
  const label = e && askedOf(e.tool, { prompt, options, questions: [{ question: prompt, options: options.map((label) => ({ label })) }] }, e)[0]?.label;
  const what = label?.replace(/^(Chose|Answered) ?/, "");
  toast({ level: "info", message: !label || label === "No answer" ? "This question is over" : `Already answered${what && `: ${what}`}` });
}

/** Answer a board's ask; resolves true when the server took it. */
export async function answerAsk(b: Whiteboard, a: AskAnswer): Promise<boolean> {
  const ask = b.ask;
  if (!ask) return false;
  const seq = state.sessions[b.session_id]?.entries.at(-1)?.seq ?? 0, asked = structuredClone(unwrap(ask)), chat = b.session_id;
  // Noted first: the board's update (the ask cleared) may arrive before the reply.
  setState("answered", ask.id, { board: { ...unwrap(b), ask: asked }, answer: a, seq });
  const forget = () => setState("answered", produce((d) => void delete d[ask.id]));
  try {
    await api.answerBoard(b.id, ask.id, a);
    // By then the chat has its own line for it, or the work has stopped.
    setTimeout(forget, 6000);
    return true;
  } catch (e) {
    forget();
    // (The line of the answer that counts comes with the server's next words, if it isn't there yet.)
    if ((e as { code?: string }).code === "not_found") setTimeout(over, 300, chat, asked, seq);
    else toastError(e, a.type === "signature" ? "The signature wasn't sent" : "The answer wasn't sent");
    return false;
  }
}

/** What each choice of a question means: said with it, or on its page ("- **Postgres**: The usual"). */
export function choiceNotes(b: Whiteboard): string[] {
  const { ask, content } = b;
  if (ask?.input.type !== "choice") return [];
  if (ask.input.about) return ask.input.about;
  const lines = content.type === "markdown" ? content.markdown.split("\n").map((l) => /^\s*(?:\d+[.)]|[-*+•])\s+\*\*(.+?):?\*\*\s*[:–—-]?\s*(.+)$/.exec(l)) : [];
  return ask.input.options.map((o) => lines.find((l) => l?.[1] === o)?.[2] ?? "");
}

/** Whether a question's page says anything the question itself doesn't. */
export function pageAdds(b: Whiteboard): boolean {
  const { ask, content } = b;
  if (!ask || ask.alone) return false;
  if (content.type !== "markdown" || b.content_ref) return true;
  const said = [ask.prompt, b.title, "(pick any)", ...(ask.input.type === "choice" ? ask.input.options : []), ...choiceNotes(b)].map((s) => s.trim()).filter(Boolean);
  const left = said.sort((x, y) => y.length - x.length).reduce((text, part) => text.split(part).join("\n"), content.markdown);
  return /[\p{L}\p{N}]/u.test(left.replace(/^\s*(?:\d+[.)]|[-*+•])(?=\s|$)/gm, ""));
}

/** Tiles opened from a question, by the question: they close with it. */
const opened = new Map<string, string>();
export function openAskPage(b: Whiteboard) {
  const had = paneShowingBoard(b.id), pane = openBoard(b.id);
  if (b.ask && pane && !had) opened.set(b.ask.id, pane);
}
/** That question is over. Whether `paneId` was opened for it. */
export function askOver(askId: string, paneId: string): boolean {
  const mine = opened.get(askId) === paneId;
  if (mine) opened.delete(askId);
  return mine;
}

export async function confirmDeleteBoard(b: Whiteboard): Promise<boolean> {
  const ok = await confirmDialog({
    title: "Delete this whiteboard?",
    body: `“${b.title}” is removed for good, on every device.${b.ask ? " The question on it is cancelled." : ""} The chat stays.`,
    confirmLabel: "Delete whiteboard",
    danger: true,
  });
  if (!ok) return false;
  try {
    await api.deleteBoard(b.id);
    return true;
  } catch (e) {
    toastError(e, "Could not delete the whiteboard");
    return false;
  }
}

// ── what the user sees of a board (snapshots) ────────────────────────────

/**
 * "Ask about this": a picture of the board as you see it (where the device
 * can take one) and its name, in its chat's message box.
 */
export async function askAboutBoard(b: Whiteboard, boardPane?: string | null) {
  // The picture first: on phones going to the chat moves the board off screen.
  // A web view already has one (its last frame); anything else asks the device.
  const shot = boardPane ? (webViewShot(boardPane) ?? (await captureTile(boardPane))) : null;
  const chat = boardChat(b);
  const pane = paneShowing(chat) ?? openSession(chat, { beside: true });
  if (!pane) return;
  await mention(pane, b.title || "Whiteboard", `whiteboard ${b.id}`);
  if (shot) {
    const name = `${b.title.replace(/[^\w .-]+/g, "").trim() || "whiteboard"}.${shot.mime === "image/jpeg" ? "jpg" : shot.mime === "image/webp" ? "webp" : "png"}`;
    stageAttachments(pane, [
      {
        id: Math.random().toString(36).slice(2),
        kind: "image",
        name,
        mime: shot.mime,
        data: shot.data,
        preview: `data:${shot.mime};base64,${shot.data}`,
        width: shot.width,
        height: shot.height,
        size: Math.round((shot.data.length * 3) / 4),
      },
    ]);
  }
  focusPane(pane);
  focusComposer(pane);
  if (workspace.mode() === "mobile") toast({ level: "info", message: shot ? "Added with a picture of it to the chat's message box." : "Added to the chat's message box.", timeout: 1800 });
}

/** The page a web view tile shows, as it is on screen (its canvas). */
function webViewShot(paneId: string): { mime: string; data: string; width: number; height: number } | null {
  const c = document.querySelector<HTMLCanvasElement>(`[data-pane-id="${paneId}"] .wv-canvas.shown`);
  if (!c || !c.width || !c.height) return null;
  try {
    const url = c.toDataURL("image/jpeg", 0.85);
    return { mime: "image/jpeg", data: url.slice(url.indexOf(",") + 1), width: c.width, height: c.height };
  } catch {
    return null;
  }
}
