// "Reopen closed tile": Ctrl+Shift+T, Alt+Shift+W, the command palette. A tile comes back where it stood and as big as it
// was, with what was half written in it, several one after the other. What gave way to something else in its tile (a chat
// picked in the list, Enter in the palette) comes back the same way, and Back undoes the closing of a tile with it
// (lib/trail.ts). Kept in memory, on this device. Comes soon after the app, before anything is closed.
import { batch } from "solid-js";
import { ALT, MOD, SHIFT } from "../components/TopBar";
import { putBack } from "./placing";
import { ensureLoaded, state } from "./store";
import { isTauri } from "./util";
import {
  closePane,
  composerAttachments,
  draftsOf,
  focusPane,
  forgetGhost,
  getDraft,
  ghosts,
  givesWay,
  isPrivatePane,
  isUnusedPane,
  paneShowing,
  paneShowingBoard,
  paneShowingNote,
  remoteMeta,
  setComposerAttachments,
  setDraft,
  setKeeper,
  setPaneContent,
  stageAttachments,
  stagedAttachments,
  tileDrafts,
  tiling,
  type LayoutNode,
  type Pane,
  type PaneContent,
} from "./workspace";

/** A browser keeps Ctrl+Shift+T for its own tabs. */
export const REOPEN_KEYS = !isTauri && matchMedia("(display-mode: browser)").matches ? `${ALT} ${SHIFT} W` : `${MOD} ${SHIFT} T`;

interface Closed {
  pane: Pane;
  /** The mosaic's place, and what the server calls it. */
  mosaic: number;
  name?: string;
  root: LayoutNode;
  weight?: number;
  max: boolean;
  /** Puts back what was being written in a new chat. (What is written for a chat stays with that.) */
  write: () => void;
  /** Something was being written in it. */
  begun: boolean;
  /** The tile isn't gone: something else took its place there. */
  stays?: boolean;
}
/** The last one last. */
const closed: Closed[] = [];
let server = tiling.serverKey();
const here = () => {
  if (server !== tiling.serverKey()) closed.length = 0;
  server = tiling.serverKey();
  return closed;
};

setKeeper((id, w, stays) => {
  const pane = tiling.panes[id], c = pane.content;
  // Not an empty place, a new chat nobody used, or a private one (that is deleted when it is closed).
  if (c.type === "other" || (c.type === "draft" && c.kind === "assist") || isPrivatePane(id) || isUnusedPane(id)) return;
  const mosaic = tiling.list.indexOf(w);
  const what = (key: string) => [key, getDraft(id, key), composerAttachments(key), [...stagedAttachments(id, key)]] as const;
  const written = stays ? [] : tileDrafts(id).map(what);
  const write = () => {
    for (const [key, text, files, staged] of written) {
      if (text) setDraft(id, text, key, false);
      if (files.length) setComposerAttachments(key, files);
      stageAttachments(id, [...staged], key);
    }
  };
  const begun = draftsOf(id).map(what).some(([, ...all]) => all.some((x) => x.length));
  here().push({ pane: JSON.parse(JSON.stringify(pane)), mosaic, name: remoteMeta[mosaic].id, root: w.root()!, weight: w.weights()[id], max: w.maximized() === id, write, begun, stays });
  if (closed.length > 20) closed.shift();
});

/** The tile that shows a chat, a note or a board. */
const shownIn = (c: PaneContent) =>
  c.type === "chat" ? c.sessionId && paneShowing(c.sessionId) : c.type === "note" ? paneShowingNote(c.noteId) : c.type === "whiteboard" ? paneShowingBoard(c.boardId) : null;

/** A tile shows this terminal. */
export const terminalShown = (termId: string) => Object.values(tiling.panes).some(({ content: c }) => c.type === "terminal" && c.termId === termId);

/** Where one reads in it doesn't make it another thing, nor what a new chat is to begin with. */
export const keyOf = (c?: PaneContent) => (c ? JSON.stringify({ ...c, draft: undefined, at: undefined }) : "");

/** Whether what it showed is still there, and (another thing in its tile) not on a tile again. */
const lives = ({ pane: { id, content: c }, stays }: Closed) => {
  const now = tiling.panes[id]?.content;
  if (stays && (!now || keyOf(now) === keyOf(c) || shownIn(c))) return false;
  // (A terminal that was put away may be back from the New menu.)
  if (c.type === "terminal") return !c.termId || !terminalShown(c.termId);
  return c.type === "chat" ? !c.sessionId || !!state.sessions[c.sessionId] : c.type === "note" ? !!state.notes[c.noteId] : c.type !== "whiteboard" || !!state.boards[c.boardId];
};
export const canReopen = () => here().some(lives);

/** The tile that was closed last comes back. */
export function reopenTile() {
  const t = here().findLast(lives);
  if (t) bringBack(t);
}
/** For Back (lib/trail.ts): the closed tile that was `id`, if it is kept and `shows` this at the end. */
export const closedTile = (id: string, shows: (c: PaneContent) => boolean) => here().findLast((t) => t.pane.id === id && !t.stays && lives(t) && shows(t.pane.content));

export function bringBack(t: Closed) {
  const { id, content: c } = t.pane;
  const done = () => void closed.splice(closed.indexOf(t), 1);
  if (c.type === "chat" && c.sessionId) void ensureLoaded(c.sessionId).catch(() => {});
  // (A note or a board stands in one tile.)
  const there = tiling.panes[id] ? id : c.type === "chat" ? null : shownIn(c);
  if (there) {
    done();
    if (t.stays) setPaneContent(id, c);
    return focusPane(there);
  }
  let i = t.mosaic;
  // Another mosaic is in that place by now: it comes to where one is.
  if (tiling.list[i].order().length && t.name && remoteMeta[i].id !== t.name) i = tiling.active();
  const w = tiling.list[i];
  done();
  const out = givesWay(w);
  if (out) {
    // To the bottom of the pile: the next press goes on to what was closed before, not back to this one.
    const kept = closed.length;
    closePane(out);
    if (closed.length > kept) closed.unshift(closed.pop()!);
  }
  // (The start page stands where the last tile was closed. That makes room.)
  const [start, more] = w.order(), makesRoom = !!start && !more && isUnusedPane(start);
  batch(() => {
    for (const g of ghosts()) if (g.id === id) forgetGhost(g);
    tiling.setPanes(id, { id, content: c });
    t.write();
    w.setRoot((root) => putBack(root, t.root, id));
    if (t.weight) w.setWeights((m) => ({ ...m, [id]: t.weight! }));
    w.setMaximized((m) => (t.max || (m && tiling.mode() !== "tile") ? id : null));
    // (One change: Back knows then what stood in front.)
    focusPane(id);
  });
  if (makesRoom) closePane(start, false);
}
