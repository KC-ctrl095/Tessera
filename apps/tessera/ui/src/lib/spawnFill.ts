// Filling a spawned tile: the choices the palette offers, and what a web view's address field
// does with what was typed. Loads with them, not on the first screen.
import type { BoardContent } from "../proto/BoardContent";
import { checkBoardUrl, toAddress } from "./boardUrls";
import { pageTitle } from "./boards";
import { ownerHere, type SpawnKind } from "./spawn";
import { api, setState, state, upsertSession } from "./store";
import { toastError } from "./ui";
import { adoptSpawnedBoard, workspace } from "./workspace";

export const SPAWN: { kind: SpawnKind; label: string; icon: "chat" | "globe" | "note" | "terminal"; desc: string }[] = [
  { kind: "chat", label: "Chat", icon: "chat", desc: "A new chat" },
  { kind: "url", label: "Web view", icon: "globe", desc: "A browser tile the agent can use too" },
  { kind: "note", label: "Note", icon: "note", desc: "A note you write in Markdown" },
  { kind: "terminal", label: "Terminal", icon: "terminal", desc: "A command line on your server or a machine, for you only" },
];

/**
 * The chat a board made from a spawned tile goes with (`create_board` needs
 * one): the tile's own, a chat in its mosaic, the latest chat, or a new one.
 */
async function ownerFor(paneId: string): Promise<string> {
  const c = workspace.panes[paneId]?.content;
  const want = c?.type === "draft" ? c.sessionId : null;
  if (want && state.sessions[want]) return want;
  const here = ownerHere();
  if (here) return here;
  const latest = Object.values(state.sessions)
    .map((s) => s.info)
    .filter((i) => i.kind === "chat" && !i.private && !i.archived && !i.internal)
    .sort((a, b) => b.updated_at - a.updated_at)[0];
  if (latest) return latest.id;
  const info = await api.createSession({ title: "Web views" });
  upsertSession(info);
  setState("sessions", info.id, "loaded", true);
  return info.id;
}

/** Tiles waiting for their board: a second "Go" (Enter and the button, a double tap) never makes a second one. */
const filling = new Set<string>();

/** Give a spawned tile its content: it becomes a board, in place. Resolves false when refused. */
export async function fillDraft(paneId: string, title: string, content: BoardContent): Promise<boolean> {
  if (filling.has(paneId)) return false;
  filling.add(paneId);
  try {
    const owner = await ownerFor(paneId);
    const b = await api.createBoard(owner, title, content, true);
    setState("boards", b.id, b);
    adoptSpawnedBoard(paneId, b.id);
    return true;
  } catch (e) {
    toastError(e, "It couldn't be shown");
    return false;
  } finally {
    filling.delete(paneId);
  }
}

/** What a web view's address field was given: an error, or the board's content. */
export function urlContent(raw: string): { title: string; content: BoardContent } | string {
  const u = toAddress(raw);
  if (!u) return "Type an address, or words to search for.";
  const c = checkBoardUrl(u);
  if (!c.ok) return c.reason;
  return { title: pageTitle(c.url.toString()), content: { type: "url", url: c.url.toString() } };
}
