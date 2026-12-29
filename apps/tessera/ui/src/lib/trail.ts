// Back undoes the last step: it brings back the chat I came from, the tile I closed, the search a chat was picked in.
// A step is what took the place I was at off the screen, or opened a tile beside it, or put one in front of the others.
// Going sideways is none (a swipe, a mark, a tile that is in view), nor is what another device did. Each has an entry in
// the pile of what Back closes (`useBackToClose`), so an open sheet or page goes first, and with nothing left Back leaves
// the app. Where the list covers the chat (a phone), a chat picked in it leads back to the list and from there out of the
// app, never to another chat: whoever pressed once too often would write in the wrong one.
import { batch, createEffect, createMemo, createSignal, on, onCleanup, untrack } from "solid-js";
import { layersChanged, useBackToClose } from "../components/primitives";
import "./twice";
import { bringBack, closedTile, keyOf } from "./reopen";
import { ensureLoaded, state } from "./store";
import { drawerOpen, drawerSearch, setDrawerOpen } from "./ui";
import { touchUi } from "./util";
import { closePane, dropFocus, focusPane, holdsDraft, isPrivatePane, isUnusedPane, place, quiet, setPaneContent, shownPanes, sideBySide, switchWorkspace, toggleMaximize, wentTo, workspace, workspaceServer, type PaneContent } from "./workspace";

interface Place {
  server: string | null;
  mosaic: number;
  pane: string;
  content?: PaneContent;
  /** What it shows, whatever tile that is in. */
  key: string;
  /** It shows a chat nobody has written in yet: that is only itself in its own tile. */
  fresh: boolean;
  /** The tiles its mosaic had while I was there, and what they showed. */
  tiles: Map<string, PaneContent | undefined>;
  /** It stood in front of them, alone on the screen. */
  full: boolean;
  /** When its chat was last at work. */
  used?: number;
}
interface Step {
  /** None: in the list, over the chat. That is always the first step. */
  from?: Place;
  /** The tile this step opened. */
  opened?: Place;
  /** The tile that made room for that one, where nine stood. */
  gave?: string;
  /** It closed the tile I was in. */
  closed?: boolean;
  /** It began a new chat. */
  fresh?: boolean;
  /** What stood in the drawer's search. */
  search: string;
}

/** Back doesn't lead through the whole day. */
const MAX = 12;

/** The tile that stands alone in front of the others. (A phone has one at a time anyway.) */
const inFront = () => (workspace.mode() === "mobile" || workspace.order().length < 2 ? null : workspace.maximized());
const contentOf = (id: string): PaneContent | undefined => workspace.panes[id]?.content;
const copyOf = (id: string) => { const c = contentOf(id); return c && (JSON.parse(JSON.stringify(c)) as PaneContent); };
const isFresh = (c?: PaneContent) => c?.type === "chat" && !c.sessionId;
const updated = (c?: PaneContent) => (c?.type === "chat" && c.sessionId ? state.sessions[c.sessionId]?.info.updated_at : undefined);

const here = (): Place => {
  const pane = workspace.focused() ?? "";
  const c = contentOf(pane);
  return {
    server: workspaceServer(),
    mosaic: workspace.active(),
    pane,
    content: copyOf(pane),
    key: keyOf(c),
    fresh: isFresh(c),
    tiles: new Map(workspace.order().map((id) => [id, copyOf(id)])),
    full: inFront() === pane,
    used: untrack(() => updated(c)),
  };
};
const same = (a: Place, b: Place) => a.key === b.key && (a.pane === b.pane || !a.fresh || !contentOf(a.pane));
/** Its tile was closed, and can come back with what was begun in it. */
const kept = (p: Place) => (contentOf(p.pane) ? undefined : closedTile(p.pane, (c) => keyOf(c) === p.key));
/** (One new chat with nothing in it looks like another.) */
const blank = (p: Place) => p.fresh && !holdsDraft(p.pane) && !kept(p);
const inView = (p: Place) => shownPanes().split(" ").some((id) => keyOf(contentOf(id)) === p.key && (!p.fresh || id === p.pane || (blank(p) && !holdsDraft(id))));

/** Nothing to go back to: what it showed was deleted, or stood nowhere but in a tile that is closed. */
const gone = (p: Place) => {
  const c = p.content;
  if (c?.type === "chat" && c.sessionId) return !state.sessions[c.sessionId];
  if (c?.type === "whiteboard") return !state.boards[c.boardId];
  if (c?.type === "note") return !state.notes[c.noteId];
  // A terminal that ended, or a tile still waiting for what it will show, isn't put in the place of something else.
  return !c || (c.type !== "file" && !(c.type === "terminal" && c.termId) && !kept(p) && (p.fresh ? !contentOf(p.pane) : keyOf(contentOf(p.pane)) !== p.key));
};

/** The tile is as it was opened, nothing said or typed in it, in no other chat it showed since: Back takes it away again. */
const untouched = (p: Place) => {
  const c = contentOf(p.pane);
  if (keyOf(c) !== p.key || isPrivatePane(p.pane) || holdsDraft(p.pane)) return false;
  return c!.type === "chat" ? p.fresh || updated(c) === p.used : c!.type === "note" || c!.type === "file" || c!.type === "whiteboard";
};

/** In front of the others or among them, as it was. (Unless the tile I leave stays, and with that one they can't be read.) */
const show = (p: Place, id: string) => {
  focusPane(id);
  const full = inFront() === id;
  if (p.full ? !full : full && (workspace.mode() !== "tile" || sideBySide())) toggleMaximize(id);
};

const bring = (p: Place): void => {
  const c = p.content!, own = contentOf(p.pane);
  const at = keyOf(own) === p.key ? p.pane : p.fresh ? undefined : Object.keys(workspace.panes).find((id) => keyOf(contentOf(id)) === p.key);
  if (at) return show(p, at);
  const closed = kept(p);
  if (closed) return bringBack(closed);
  if (c.type === "chat" && c.sessionId) void ensureLoaded(c.sessionId).catch(() => {});
  // Where it stood, unless words nobody sent or a running command stand there now.
  const free = own && (own.type === "chat" ? (own.sessionId ? !isPrivatePane(p.pane) : isUnusedPane(p.pane)) : own.type !== "terminal");
  if (free) {
    setPaneContent(p.pane, c);
    show(p, p.pane);
  } else {
    switchWorkspace(p.mosaic);
    place(c);
  }
};

/** The list covers the chat. */
const covers = () => workspace.mode() === "mobile";

/** The tile the step opened, when it still can go. */
const shut = (s: Step) => (s.opened && untouched(s.opened) ? s.opened : undefined);
/** Undoing it changes what is on the screen: what it leads to isn't gone, and isn't there already with nothing to close. (A
 *  tile that something was written in stays: from there Back leads to where I came from, and closes no other one.) */
const live = (s: Step) => {
  if (!s.from) return covers() && !drawerOpen();
  const tile = shut(s);
  return !gone(s.from) && (!inView(s.from) || (!s.from.full && !!inFront()) || (!!tile && inView(tile)) || (!!s.opened && s.opened.pane === workspace.focused()));
};

/** Runs as long as the app's frame does. */
export function keepTrail() {
  const [steps, setSteps] = createSignal<Step[]>([]);
  const entries: (() => void)[] = [];
  let at: Place | undefined;
  let going = false;
  // While no step would change anything, no press is spent on them. (They can again: folded, one of two tiles is out of view.)
  const some = createMemo(() => steps().some(live));

  const undo = () => {
    const list = steps(), k = list.findLastIndex(live), s = list[k];
    if (!s) return;
    // (Android's Back puts its keyboard away first and leaves the focus: the next message box must not call it up again.)
    if (touchUi()) dropFocus();
    // (A new chat that something was sent in is one of the list by now.)
    if (!s.from || (covers() && s.fresh && !here().fresh)) {
      const search = list[0].from ? "" : list[0].search;
      setSteps([{ search }]);
      drawerSearch.next = search;
      drawerSearch.first = true;
      setDrawerOpen(true);
      return true;
    }
    // (Where I was then has been closed by hand since: it comes back, and that is all this press does.)
    const { from } = s, tile = kept(from) ? undefined : shut(s);
    going = true;
    try {
      batch(() => {
        setSteps(list.slice(0, k));
        if (tile) closePane(tile.pane);
        const gave = tile && s.gave && closedTile(s.gave, () => true);
        if (gave) bringBack(gave);
        bring(from);
      });
    } finally {
      going = false;
    }
    if (s.search) {
      drawerSearch.next = s.search;
      setDrawerOpen(true);
    }
  };
  createEffect(() => {
    // (A chat picked in a search counts twice: the list that comes back with it takes a press to close.)
    const need = steps().reduce((n, s) => n + (s.from && s.search ? 2 : 1), 0);
    while (entries.length < need) entries.push(useBackToClose(undo, () => !some(), true));
    while (entries.length > need) entries.pop()!();
  });
  createEffect(on(some, layersChanged));
  /** In the list, where that covers the chat: it is where Back leads to, whatever was before. */
  const picked = () => covers() && drawerOpen() && setSteps([{ search: drawerSearch.now }]);
  createEffect(on(wentTo, picked, { defer: true }));
  createEffect(() => { if (!drawerOpen()) drawerSearch.first = false; });
  const went = (was: Place, now: Place) => {
    const opened = was.mosaic === now.mosaic && !!now.pane && !was.tiles.has(now.pane);
    // (With the last one the start page comes.)
    const closed = !contentOf(was.pane) && (!opened || now.fresh);
    // Where the list covers the chat only what was closed last comes back: whoever tidies up goes on to the list.
    const list = steps().filter((s) => !(closed && s.closed && covers())), last = list.at(-1);
    const add = (s: Step) => setSteps([...(list.length < MAX ? list : list.toSpliced(list[0].from ? 0 : 1, 1)), s]);
    if (was.server !== now.server) setSteps([]);
    else if (picked()) return;
    // The same place, but now in front of the others: that is a step, and among them again it is undone.
    else if (was.pane === now.pane && was.key === now.key && was.full !== now.full) {
      if (now.full) add({ from: was, search: "" });
      else if (last?.from && last.from.pane === now.pane && !last.from.full && !last.opened) setSteps(list.slice(0, -1));
    } else if (was.key === now.key && (was.pane === now.pane || !was.fresh)) return;
    // From one tile to another, and both are in view. (Unless something was dropped on that one: what stood in it comes back.)
    else if (!opened && inView(was)) {
      const had = was.tiles.get(now.pane), from: Place = { ...now, content: had, key: keyOf(had), fresh: isFresh(had), full: false };
      if (had && from.key !== now.key && !gone(from) && !inView(from)) add({ from, search: "" });
    }
    // Walked back by hand: that step is done with. (Closed with words begun in it, the tile comes back. A new chat in the
    // place of another is no way back, though one stood there before.)
    else if (last && (last.from ? same(last.from, now) && !(now.fresh && was.pane === now.pane) : now.fresh && !contentOf(was.pane)) && !kept(was)?.begun) setSteps(last.from ? list.slice(0, -1) : list);
    else if (!gone(was)) add({ from: was, closed, opened: opened ? now : undefined, gave: opened ? [...was.tiles.keys()].find((id) => id !== was.pane && !contentOf(id)) : undefined, fresh: now.fresh, search: drawerOpen() ? drawerSearch.now : "" });
  };
  createEffect(() => {
    const now = here(), was = at;
    at = now;
    if (was && !going && !quiet) untrack(() => went(was, now));
  });
  onCleanup(() => entries.splice(0).forEach((off) => off()));
}
