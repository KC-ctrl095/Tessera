// New tiles, at once and without a dialog: a chat, a web view or a note (the
// top bar's New chat button and its menu, a phone tile's "new" menu, the
// palette). A web view starts as an empty browser tile on this device; given
// an address it becomes a `url` board (`create_board`) in that very tile, and
// the server keeps a live browser tab for it (components/board/WebView.tsx).
// A note is made at once (`save_note`) and opens in its editor. A terminal opens
// on the server at once, or asks in the tile where (when a machine allows one
// too); see components/terminal.
import { newNote } from "./notes";
import { focusComposer, newChat, openPane, paneSession, workspace } from "./workspace";

export type SpawnKind = "chat" | "url" | "note" | "terminal";


/** The chat a spawned tile belongs with: the focused one, else a chat in this mosaic. */
export function ownerHere(): string | null {
  const f = workspace.focused();
  const own = f ? paneSession(f)?.info : undefined;
  if (own && !own.private && own.kind !== "subagent") return own.id;
  for (const id of workspace.order()) {
    const info = paneSession(id)?.info;
    if (info && !info.private && (info.kind === "chat" || info.kind === "channel")) return info.id;
  }
  return null;
}

/** Spawn a tile beside the focused one. */
export function spawnTile(kind: SpawnKind): string | null {
  if (kind === "chat") {
    const id = newChat({ newPane: true });
    if (id) focusComposer(id);
    return id;
  }
  if (kind === "note") {
    void newNote();
    return null;
  }
  if (kind === "terminal") return openPane({ type: "terminal" });
  return openPane({ type: "draft", kind: "url", sessionId: ownerHere() });
}
