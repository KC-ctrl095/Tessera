// Whiteboard identifiers and the small helpers used in chat and mosaic rows.
import type { BoardContent } from "../proto/BoardContent";
import type { Whiteboard } from "../proto/Whiteboard";
import type { IconName } from "../components/icons";
import { createStore } from "solid-js/store";
import { api, call, setState } from "./store";
import { argsObject } from "./tools";
import { toastError } from "./ui";
import { ownRow } from "./util";
import { askServerToShowBeside, focusPane, openBoard, paneShowingBoard, workspace } from "./workspace";

export type BoardKind = BoardContent["type"];

export const BOARD_KIND: Record<BoardKind, { label: string; icon: IconName }> = {
  html: { label: "Visual", icon: "cube" },
  markdown: { label: "Notes", icon: "file" },
  image: { label: "Image", icon: "image" },
  url: { label: "Web page", icon: "globe" },
  local: { label: "Web app", icon: "appWindow" },
};

export const kindOf = (b: Whiteboard | undefined): BoardKind => b?.content.type ?? "html";






export const isBoardTool = (name: string) => /^(whiteboard|board|show_board)$/i.test(name);
/** A call that asks the person something: `whiteboard`'s `ask`, or Claude Code's own question tool. */
export const isQuestion = (name: string, args: unknown) => name === "AskUserQuestion" || (isBoardTool(name) && argsObject(args)?.action === "ask");

// ── boards the user puts up ──────────────────────────────────────────────


/** A short name for a web page board: its host and path, without the scheme. */
export function pageTitle(raw: string): string {
  try {
    const u = new URL(raw);
    const path = u.pathname === "/" ? "" : u.pathname.replace(/\/$/, "");
    return (u.host.replace(/^www\./, "") + path).slice(0, 80);
  } catch {
    return "Web page";
  }
}

/**
 * Show something beside a chat yourself (a web page, an image, notes): the
 * server puts its tile next to the chat's, and the agent can look at it.
 * Resolves with the board, or null when it was refused.
 */
export async function showBesideChat(sessionId: string, title: string, content: BoardContent): Promise<Whiteboard | null> {
  let b: Whiteboard;
  // Before asking: the server's tile can arrive before its reply does.
  askServerToShowBeside(sessionId);
  try {
    b = await api.createBoard(sessionId, title.trim(), content, ownRow());
  } catch (e) {
    toastError(e, "It couldn't be shown");
    return null;
  }
  setState("boards", b.id, b);
  // The server adds the tile to the shared layout (it usually arrives with the
  // reply); when it didn't, or the chat's tile isn't shared (a phone's never is), open one here.
  const reveal = (tries: number) => {
    const tile = paneShowingBoard(b.id);
    if (tile) {
      // One tile at a time on phones: go to it, or it would appear off screen.
      if (workspace.mode() === "mobile") focusPane(tile);
      return;
    }
    if (tries > 0) setTimeout(() => reveal(tries - 1), 300);
    else openBoard(b.id);
  };
  setTimeout(() => reveal(ownRow() ? 0 : 4), 60);
  return b;
}

/**
 * "Watch" on one of the agent's browser steps: its background tab becomes a
 * web view of yours (the page as it is; the agent carries on in it), opened
 * where you are: beside the chat in this mosaic, else in a new tile here.
 * A tab that is gone (closed, or the server restarted) opens its last
 * address instead.
 */
export async function watchTab(sessionId: string, tab: string, fallback?: { url: string; title?: string }): Promise<string | null> {
  let b: Whiteboard;
  try {
    b = await call<Whiteboard>({ method: "browser_watch", params: { session_id: sessionId, tab } });
  } catch (e) {
    if (fallback?.url) {
      const shown = await showBesideChat(sessionId, fallback.title || pageTitle(fallback.url), { type: "url", url: fallback.url });
      return shown?.id ?? null;
    }
    toastError(e, "That page can't be shown");
    return null;
  }
  setState("boards", b.id, b);
  setWatched(tab, b.id);
  const pane = openBoard(b.id);
  if (pane && workspace.mode() === "mobile") focusPane(pane);
  return b.id;
}

/** Background tabs watched from this device (tab → its web view's board). */
const [watched, setWatched] = createStore<Record<string, string>>({});
export const watchedBoard = (tab: string): string | undefined => watched[tab];
