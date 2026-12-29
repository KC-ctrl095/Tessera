// App-wide tiling: nine workspaces ("mosaics" in the UI), each a binary split tree
// of tiles plus a layout. The tree is the source of truth for tile *order*
// and for the dwindle geometry; the other layouts (master, columns, rows,
// grid, monocle) derive their geometry from that order, so switching layouts
// never loses which chats are open. Presentation (tiled, two-up carousel,
// single-tile swipe) is derived from the viewport, so folding/unfolding a
// device never changes the layout, drafts or scroll positions.
import { batch, createComputed, createMemo, createRoot, createSignal, on, untrack, type Accessor, type Setter } from "solid-js";
import { createStore, produce, reconcile, type SetStoreFunction } from "solid-js/store";
import type { ModelRef } from "../proto/ModelRef";
import type { Mosaic } from "../proto/Mosaic";
import type { MosaicTile } from "../proto/MosaicTile";
import type { PermissionMode } from "../proto/PermissionMode";
import type { ThinkingLevel } from "../proto/ThinkingLevel";
import { added, fits, flow, forScreen, roomy, treeGeometry } from "./arrange";
import type { Attachment } from "./images";
import { chatState, type ChatState } from "./chatState";
import { tileParts } from "./dragState";
import { editing, forgetEditing, setEditing } from "./editing";
import { allNeeds, ensureLoaded, onBoardRemoved, onNoteEvent, onSessionRemoved, privateIds, setOpenSessionsProvider, setState, state } from "./store";
import { saidHere } from "./told";
import { toast } from "./ui";
import { clamp, debounce, lsGet, lsSet, phoneScreen, reducedMotion, uid } from "./util";
import { storedFile, viewFileOf, type ViewFile } from "./viewFile";

/** Settings chosen for a chat before its session exists. */
export interface NewChatDraft {
  model?: ModelRef;
  thinking?: ThinkingLevel;
  permission?: PermissionMode;
  cwd?: string;
  /** Start the chat with this bot. */
  botId?: string;
  /** A private chat: held only in the server's memory, never saved anywhere. */
  private?: boolean;
  /** The private chat that was here ended with a restart of the server. */
  ended?: boolean;
  /** Fast mode (priority processing) once the chat starts. */
  fast?: boolean;
  /** Opt into Daybreak Blue only when OpenAI confirms model access. */
  daybreak?: boolean;
  /** false: the agent may not start subagents. */
  subagents?: boolean;
}

/** Where somebody reads in a file or a note: pixels on a drawn page, the first character in view of a text (`by`: how far its row is from the edge, none at the very top; `source`: chosen instead of the page). */
export type ReadAt = { top: number; left: number; by?: number; source?: boolean };

/**
 * What a tile shows. `chat` covers every session kind (plain chats, bot
 * chats, channels and private bot DMs); `sessionId: null` is a new chat.
 */
export type PaneContent =
  | { type: "chat"; sessionId: string | null; draft?: NewChatDraft }
  /** Something an agent shows the user (see components/board). */
  | { type: "whiteboard"; boardId: string }
  /** A note from the notes library, with its editor (see components/notes). */
  | { type: "note"; noteId: string; /** On this device only. */ at?: ReadAt }
  /** A text file from a chat, to read (see components/files). Kept on this device only. */
  | { type: "file"; file: ViewFile; at?: ReadAt }
  /**
   * A tile spawned from "+" before it has content: a web page waiting for its
   * address, an image for its file, a web app for its port. It becomes a board
   * (`create_board`) once given one; until then it stays on this device.
   */
  | { type: "draft"; kind: DraftKind; sessionId?: string | null }
  /**
   * A terminal (see components/terminal): on the server (`machine: null`) or a
   * machine; `machine` undefined while the place is being chosen. It belongs to
   * this device: kept here only, never shared with other devices' mosaics.
   */
  | { type: "terminal"; machine?: string | null; termId?: string }
  /** A tile another client made that this version doesn't understand: kept as it is. */
  | { type: "other"; tile: Record<string, unknown> };

/** Spawned tiles waiting for content; "assist" is an empty space left by a snap, offering things to fill it. */
/** A spawned web view waiting for its address ("url"), or empty space a snap layout left ("assist"). */
export type DraftKind = "url" | "assist";

export interface Pane {
  id: string;
  content: PaneContent;
}

/** `h` = children side by side (vertical divider); `v` = stacked. */
export type SplitDir = "h" | "v";
export type LayoutNode =
  | { t: "leaf"; pane: string }
  /** `auto`: nobody made or moved it. Its sides are even, and another screen may lay them out otherwise (lib/arrange.ts). */
  | { t: "split"; id: string; dir: SplitDir; ratio: number; auto?: boolean; a: LayoutNode; b: LayoutNode };

export type LayoutKind = "dwindle" | "master" | "columns" | "rows" | "grid" | "monocle";

export const LAYOUTS: { id: LayoutKind; label: string; desc: string }[] = [
  { id: "dwindle", label: "Automatic", desc: "By the shape of the screen" },
  { id: "master", label: "One large", desc: "The others beside it" },
  { id: "columns", label: "Columns", desc: "All side by side" },
  { id: "rows", label: "Rows", desc: "One under the other" },
  { id: "grid", label: "Grid", desc: "All the same size" },
  { id: "monocle", label: "One at a time", desc: "With tabs" },
];

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type DividerTarget = { kind: "split"; id: string } | { kind: "mfact" } | { kind: "weights"; a: string; b: string };

export interface DividerGeom {
  id: string;
  dir: SplitDir;
  /** Rect the divider splits (fractions of the workspace). */
  parent: Rect;
  ratio: number;
  target: DividerTarget;
}

export interface Geometry {
  panes: Map<string, Rect>;
  dividers: DividerGeom[];
}

export type Direction = "left" | "right" | "up" | "down";
export type DropZone = "left" | "right" | "top" | "bottom" | "center";
export type PresentationMode = "mobile" | "dual" | "tile";

export const MAX_PANES = 9;
export const WORKSPACES = 9;
/** Two tiles side by side from here: unfolded phones (their inner screen is ~673 wide). A phone shows one, sideways too. */
export const BP_DUAL = 640;
export const BP_TILE = 1100;

interface WsData {
  root: LayoutNode | null;
  focused: string | null;
  layout: LayoutKind;
  mfact: number;
  weights: Record<string, number>;
  /** Kept on this device only: never shared with the server (see `setMosaicLocal`). */
  local?: boolean;
  /** Two-up (foldables): how much of a pair's width the first, third, fifth… tile takes (see row.ts). */
  dual?: number;
  /** The tile that has the whole screen, so the app comes back the way it was left. */
  max?: string;
  /** A name the user gave it ("Research"); none shows as "Mosaic N". */
  name?: string;
}

interface PersistedV2 {
  v: 2;
  active: number;
  workspaces: WsData[];
  panes: Record<string, Pane>;
  /** The shared layout as last agreed with the server (see mosaicSync.ts). */
  sync?: SyncState | null;
  /** Tiles of this device that aren't shared until used (see `placeholders`). */
  placeholders?: string[];
  /** What the server calls each slot's mosaic (see `remoteMeta`). */
  meta?: RemoteMeta[];
  /** Shared mosaics with no free slot here (see `overflow`). */
  overflow?: Mosaic[];
  /** Its tiles in the order in which they were looked at (see `looked`). */
  looked?: string[];
}

/** The server's layout as last agreed: the base of the three-way merge. */
export interface SyncState {
  version: number;
  base: Mosaic[];
}

/** The pre-workspaces format (a single dwindle tree). */
interface PersistedV1 {
  root: LayoutNode;
  panes: Record<string, Pane>;
  focused: string;
}

// ── tree utilities (pure) ────────────────────────────────────────────────

export function leaves(n: LayoutNode | null): string[] {
  if (!n) return [];
  return n.t === "leaf" ? [n.pane] : [...leaves(n.a), ...leaves(n.b)];
}

function mapTree(n: LayoutNode, f: (n: LayoutNode) => LayoutNode | null): LayoutNode | null {
  const r = f(n);
  if (r !== n) return r;
  if (n.t === "leaf") return n;
  const a = mapTree(n.a, f);
  const b = mapTree(n.b, f);
  if (!a) return b;
  if (!b) return a;
  return a === n.a && b === n.b ? n : { ...n, a, b };
}

const removeLeaf = (root: LayoutNode | null, id: string): LayoutNode | null =>
  root ? mapTree(root, (n) => (n.t === "leaf" && n.pane === id ? null : n)) : null;

export function insertAt(root: LayoutNode | null, target: string | null, pane: string, zone: DropZone | SplitDir, auto?: true): LayoutNode {
  const leaf: LayoutNode = { t: "leaf", pane };
  if (!root || !target || !leaves(root).includes(target)) {
    if (!root) return leaf;
    // Append at the end of the order, beside the whole tree.
    return { t: "split", id: uid("s_"), dir: "h", ratio: 0.5, auto, a: root, b: leaf };
  }
  return mapTree(root, (n) => {
    if (n.t !== "leaf" || n.pane !== target) return n;
    const dir: SplitDir = zone === "h" || zone === "left" || zone === "right" ? "h" : "v";
    const before = zone === "left" || zone === "top";
    return { t: "split", id: uid("s_"), dir, ratio: 0.5, auto, a: before ? leaf : n, b: before ? n : leaf };
  })!;
}

function validTree(n: unknown, panes: Record<string, Pane>, seen: Set<string>): n is LayoutNode {
  if (!n || typeof n !== "object") return false;
  const o = n as LayoutNode;
  if (o.t === "leaf") {
    if (!panes[o.pane] || seen.has(o.pane)) return false;
    seen.add(o.pane);
    return true;
  }
  if (o.t === "split") {
    return (
      typeof o.ratio === "number" &&
      (o.dir === "h" || o.dir === "v") &&
      validTree(o.a, panes, seen) &&
      validTree(o.b, panes, seen)
    );
  }
  return false;
}

/** A saved tree without leaves whose tile is gone or already placed (in this or another mosaic). */
function pruneTree(n: LayoutNode, panes: Record<string, Pane>, seen: Set<string>): LayoutNode | null {
  if (n.t === "leaf") {
    if (!panes[n.pane] || seen.has(n.pane)) return null;
    seen.add(n.pane);
    return n;
  }
  const a = pruneTree(n.a, panes, seen);
  const b = pruneTree(n.b, panes, seen);
  if (!a) return b;
  if (!b) return a;
  return a === n.a && b === n.b ? n : { ...n, a, b };
}

// ── geometry per layout (pure) ───────────────────────────────────────────

const FULL: Rect = { x: 0, y: 0, w: 1, h: 1 };

/** Lay `ids` out along one axis inside `box`, sized by `weights`. */
function strip(ids: string[], box: Rect, dir: SplitDir, weights: Record<string, number>, g: Geometry) {
  const w = ids.map((id) => Math.max(0.05, weights[id] ?? 1));
  const total = w.reduce((a, b) => a + b, 0);
  let off = 0;
  const rects: Rect[] = ids.map((_, i) => {
    const f = w[i] / total;
    const r = dir === "h" ? { x: box.x + box.w * off, y: box.y, w: box.w * f, h: box.h } : { x: box.x, y: box.y + box.h * off, w: box.w, h: box.h * f };
    off += f;
    return r;
  });
  ids.forEach((id, i) => g.panes.set(id, rects[i]));
  for (let i = 0; i + 1 < ids.length; i++) {
    const a = rects[i];
    const b = rects[i + 1];
    const parent = dir === "h" ? { x: a.x, y: a.y, w: a.w + b.w, h: a.h } : { x: a.x, y: a.y, w: a.w, h: a.h + b.h };
    g.dividers.push({
      id: `w:${ids[i]}:${ids[i + 1]}`,
      dir,
      parent,
      ratio: w[i] / (w[i] + w[i + 1]),
      target: { kind: "weights", a: ids[i], b: ids[i + 1] },
    });
  }
}

/** A layout some of whose tiles would be too small to use on this screen gives way to one where they aren't. */
export function computeGeometry(...of: Parameters<typeof laidOut>): Geometry {
  const [kind, , order, , , area] = of, g = laidOut(...of);
  return kind === "monocle" || order.length < 2 || fits(g, area) ? g : treeGeometry(flow(order, area), area);
}

/** (Also where it doesn't fit: for its picture, components/Arrangements.tsx.) */
export function laidOut(
  kind: LayoutKind,
  root: LayoutNode | null,
  order: string[],
  mfact: number,
  weights: Record<string, number>,
  area: { w: number; h: number },
): Geometry {
  const g: Geometry = { panes: new Map(), dividers: [] };
  const n = order.length;
  if (!n) return g;
  if (n === 1 || kind === "monocle") {
    for (const id of order) g.panes.set(id, FULL);
    return g;
  }
  const wide = area.w >= area.h * 0.9;
  switch (kind) {
    case "dwindle":
      return treeGeometry(forScreen(root, area), area);
    case "columns":
      strip(order, FULL, "h", weights, g);
      return g;
    case "rows":
      strip(order, FULL, "v", weights, g);
      return g;
    case "master": {
      const [master, ...stack] = order;
      const m = clamp(mfact, 0.15, 0.85);
      const mRect = wide ? { x: 0, y: 0, w: m, h: 1 } : { x: 0, y: 0, w: 1, h: m };
      const sRect = wide ? { x: m, y: 0, w: 1 - m, h: 1 } : { x: 0, y: m, w: 1, h: 1 - m };
      g.panes.set(master, mRect);
      g.dividers.push({ id: "mfact", dir: wide ? "h" : "v", parent: FULL, ratio: m, target: { kind: "mfact" } });
      strip(stack, sRect, wide ? "v" : "h", weights, g);
      return g;
    }
    case "grid": {
      let cols = Math.ceil(Math.sqrt(n));
      let rows = Math.ceil(n / cols);
      if (!wide) [cols, rows] = [rows, cols];
      rows = Math.ceil(n / cols);
      let i = 0;
      for (let r = 0; r < rows; r++) {
        const inRow = Math.min(cols, n - i);
        for (let c = 0; c < inRow; c++, i++) {
          g.panes.set(order[i], { x: c / inRow, y: r / rows, w: 1 / inRow, h: 1 / rows });
        }
      }
      return g;
    }
  }
  return g;
}

// ── reactive workspaces ──────────────────────────────────────────────────

const arrEq = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);

interface WsSig {
  root: Accessor<LayoutNode | null>;
  setRoot: Setter<LayoutNode | null>;
  focused: Accessor<string | null>;
  setFocused: Setter<string | null>;
  layout: Accessor<LayoutKind>;
  setLayout: Setter<LayoutKind>;
  maximized: Accessor<string | null>;
  setMaximized: Setter<string | null>;
  mfact: Accessor<number>;
  setMfact: Setter<number>;
  weights: Accessor<Record<string, number>>;
  setWeights: Setter<Record<string, number>>;
  local: Accessor<boolean>;
  setLocal: Setter<boolean>;
  name: Accessor<string | null>;
  setName: Setter<string | null>;
  dual: Accessor<number>;
  setDual: Setter<number>;
  order: Accessor<string[]>;
}

function makeWs(): WsSig {
  const [root, setRoot] = createSignal<LayoutNode | null>(null);
  const [focused, setFocused] = createSignal<string | null>(null);
  const [layout, setLayout] = createSignal<LayoutKind>("dwindle");
  const [maximized, setMaximized] = createSignal<string | null>(null);
  const [mfact, setMfact] = createSignal(0.55);
  const [weights, setWeights] = createSignal<Record<string, number>>({});
  const [local, setLocal] = createSignal(false);
  const [dual, setDual] = createSignal(0.5);
  const [name, setName] = createSignal<string | null>(null);
  const order = createMemo(() => leaves(root()), undefined, { equals: arrEq });
  return { root, setRoot, focused, setFocused, layout, setLayout, maximized, setMaximized, mfact, setMfact, weights, setWeights, local, setLocal, name, setName, dual, setDual, order };
}

function freshPane(content: PaneContent = { type: "chat", sessionId: null }): Pane {
  return { id: uid("p_"), content };
}

/** (`tiling`: for the parts of this that load later.) */
export { ws as tiling };
const ws = createRoot(() => {
  const list = Array.from({ length: WORKSPACES }, makeWs);
  const [active, setActive] = createSignal(0);
  const [panes, setPanes] = createStore<Record<string, Pane>>({});
  const [viewport, setViewport] = createSignal({ w: window.innerWidth, h: window.innerHeight });
  const [areaSize, setAreaSize] = createSignal({ w: window.innerWidth, h: window.innerHeight });
  const [serverKey, setServerKey] = createSignal<string | null>(null);

  const cur = () => list[active()];
  const geometry = createMemo(() => {
    const w = cur();
    return computeGeometry(w.layout(), w.root(), w.order(), w.mfact(), w.weights(), areaSize());
  });
  /** pane id → workspace index */
  const owner = createMemo(() => {
    const m = new Map<string, number>();
    list.forEach((w, i) => w.order().forEach((p) => m.set(p, i)));
    return m;
  });
  const mode = createMemo<PresentationMode>(() => {
    const w = viewport().w;
    return w < BP_DUAL || phoneScreen() ? "mobile" : w < BP_TILE ? "dual" : "tile";
  });

  // Start with one new-chat tile on workspace 1.
  const first = freshPane();
  setPanes(first.id, first);
  list[0].setRoot({ t: "leaf", pane: first.id });
  list[0].setFocused(first.id);

  return { list, active, setActive, panes, setPanes, viewport, setViewport, areaSize, setAreaSize, serverKey, setServerKey, cur, geometry, owner, mode };
});

/** Read-only reactive view of the tiling state (the active workspace unless stated). */
export const workspace = {
  panes: ws.panes,
  /** Index (0–8) of the active workspace. */
  active: ws.active,
  root: () => ws.cur().root(),
  focused: () => ws.cur().focused(),
  maximized: () => ws.cur().maximized(),
  layoutKind: () => ws.cur().layout(),
  order: () => ws.cur().order(),
  geometry: ws.geometry,
  mode: ws.mode,
  areaSize: ws.areaSize,
  setAreaSize: ws.setAreaSize,
  /** Which workspace a pane lives on. */
  paneWorkspace: (id: string) => ws.owner().get(id) ?? -1,
  /** Tiles of any workspace, in order. */
  orderOf: (i: number) => ws.list[i]?.order() ?? [],
  focusedOf: (i: number) => ws.list[i]?.focused() ?? null,
  layoutOf: (i: number) => ws.list[i]?.layout() ?? "dwindle",
  /** The mosaic is kept on this device only (not shared with your other devices). */
  localOf: (i: number) => !!ws.list[i]?.local(),
  /** The name the user gave a mosaic, if any. */
  nameOf: (i: number) => ws.list[i]?.name() ?? null,
  /** "Mosaic 2", or "Research" when it has a name. */
  titleOf: (i: number) => ws.list[i]?.name() ?? `Mosaic ${i + 1}`,
  /** Two-up (foldables): how much of a pair the first, third, fifth… tile takes, for the active mosaic. */
  dualRatio: () => ws.cur().dual(),
  /** A mosaic's tiled geometry for an area of the given size (previews); only tiles that exist take room. */
  geometryOf: (i: number, area: { w: number; h: number }) => {
    const w = ws.list[i];
    if (!w) return { panes: new Map<string, Rect>(), dividers: [] };
    const root = w.root();
    const tree = root ? pruneTree(root, ws.panes, new Set()) : null;
    return computeGeometry(w.layout(), tree, leaves(tree), w.mfact(), w.weights(), area);
  },
  maximizedOf: (i: number) => ws.list[i]?.maximized() ?? null,
};

window.addEventListener("resize", () => ws.setViewport({ w: window.innerWidth, h: window.innerHeight }));

const sessionOf = (p: Pane | undefined) => (p?.content.type === "chat" ? p.content.sessionId : null);

// The store resyncs whatever the tiles show (every workspace).
setOpenSessionsProvider(
  () =>
    Object.values(ws.panes)
      .map(sessionOf)
      .filter((x): x is string => !!x),
  // (Beside a phone's page there are more tiles, not seen yet.)
  () => {
    const w = ws.cur();
    return (ws.mode() === "tile" && !w.maximized() ? w.order() : [w.focused()]).map((id) => sessionOf(ws.panes[id ?? ""])).filter((x): x is string => !!x);
  },
);

/** What a tile showed is gone: so is the tile. Nobody closed it here, whoever is writing elsewhere goes on writing. */
const gone = (id: string) => batch(() => {
  setCame({ quiet: true });
  closePane(id, false);
});

onNoteEvent((e) => {
  if (e.type !== "note_removed") return;
  for (const p of Object.values(ws.panes)) {
    if (p.content.type === "note" && p.content.noteId === e.id) gone(p.id);
  }
});

onBoardRemoved((boardId) => {
  for (const p of Object.values(ws.panes)) {
    if (p.content.type === "whiteboard" && p.content.boardId === boardId) gone(p.id);
  }
});

/** Chats deleted meanwhile: a layout saved a moment before still names their tiles (see importMosaics). */
const deletedChats = new Set<string>();
onSessionRemoved((id, lost) => {
  deletedChats.add(id);
  for (const p of Object.values(ws.panes)) {
    if (sessionOf(p) === id) lost && isPrivatePane(p.id) ? emptied(p.id) : gone(p.id);
  }
  forgetDrafts(draftsOf().filter((key) => JSON.parse(key)[2] === id));
});
/** The server no longer has this tile's chat. Where a private one was, no ordinary message box ever stands: that one ended when the server restarted. */
export function emptied(id: string) {
  const from = draftIdentity(id), draft = isPrivatePane(id) ? { private: true, ended: true } : undefined;
  quietly(() => setPaneContent(id, { type: "chat", sessionId: null, draft }));
  if (draft) carryDraft(from, draftIdentity(id));
}

// ── persistence (per server) ─────────────────────────────────────────────

const storageKey = (k: string) => `tessera.workspace.${k}`;
const LAYOUT_IDS = new Set(LAYOUTS.map((l) => l.id));

/**
 * The tile a brand-new install starts with: this device's own, not shared
 * until it's used (a chat opened in it, or something typed), so signing in
 * on a second device never adds it to the shared mosaic.
 */
const placeholders = new Set<string>();

/** A new chat of this device's own in a mosaic that has nothing. */
export function startPage(w = ws.list[firstFreeWorkspace()]) {
  const p = freshPane();
  placeholders.add(p.id);
  batch(() => {
    ws.setPanes(p.id, p);
    w.setRoot({ t: "leaf", pane: p.id });
    w.setFocused(p.id);
  });
}
// No mosaic is ever seen empty: with its last tile closed (here or elsewhere) it shows the start page, and an unused one
// goes when the screen turns to another mosaic.
createRoot(() => {
  createComputed(() => {
    const w = ws.cur();
    if (ws.serverKey() && !w.order().length) untrack(() => startPage(w));
  });
  createComputed(on(ws.active, (_, was = -1) => {
    const w = ws.list[was], [id, more] = w?.order() ?? [];
    if (!id || more || !placeholders.has(id) || !isUnusedPane(id)) return;
    w.setRoot(null);
    w.setFocused(null);
    ws.setPanes(produce((d) => void delete d[id]));
    placeholders.delete(id);
  }, { defer: true }));
});

/** Saved together with the tiling, so the two always match. */
let syncState: SyncState | null = null;
export const getSyncState = () => syncState;
export function setSyncState(s: SyncState | null) {
  syncState = s;
  persist();
}

const persist = debounce((strict = false) => {
  const key = ws.serverKey();
  if (!key) { if (strict) throw new Error('Workspace identity is missing. Reload was blocked.'); return; }
  const data: PersistedV2 = {
    v: 2,
    sync: syncState,
    placeholders: [...placeholders].filter((id) => ws.panes[id]),
    meta: remoteMeta.map((m) => ({ ...m })),
    overflow,
    looked,
    active: ws.active(),
    workspaces: ws.list.map((w) => ({
      root: w.root(),
      focused: w.focused(),
      layout: w.layout(),
      mfact: w.mfact(),
      weights: w.weights(),
      ...(w.local() ? { local: true } : {}),
      ...(w.name() ? { name: w.name()! } : {}),
      ...(w.dual() !== 0.5 ? { dual: w.dual() } : {}),
      ...(w.maximized() ? { max: w.maximized()! } : {}),
    })),
    panes: Object.fromEntries(
      Object.values(ws.panes).map((p) => [
        p.id,
        // Of a private chat only where it stands: it opens again as long as the server has it.
        p.content.type === "chat" && isPrivatePane(p.id) ? { id: p.id, content: { type: "chat", sessionId: p.content.sessionId, draft: { private: true, ended: p.content.draft?.ended } } } : p.content.type === "file" ? { id: p.id, content: { type: "file", file: storedFile(p.content.file), at: p.content.at } } : JSON.parse(JSON.stringify(p)),
      ]),
    ),
  };
  if (strict) {
    const text = JSON.stringify(data), id = storageKey(key);
    localStorage.setItem(id, text);
    if (localStorage.getItem(id) !== text) throw new Error('Workspace save failed. Reload was blocked.');
  } else lsSet(storageKey(key), data);
}, 250);
/** Kept with a file's or a note's tile on this device: a reload, or bringing the tile back, returns there. */
export function keepPlace(id: string, at: ReadAt) {
  ws.setPanes(id, "content", (c) => (c.type === "file" || c.type === "note" ? { ...c, at } : c));
  persist();
}
window.addEventListener("beforeunload", () => persist.flush());
// Phones background (and then kill) apps without an unload: save on the way out.
window.addEventListener("pagehide", () => persist.flush());
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") persist.flush();
});

function normalizeContent(c: unknown): PaneContent {
  const o = c as { type?: string; sessionId?: unknown; channelId?: unknown; draft?: NewChatDraft; boardId?: string } | undefined;
  if (o?.type === "chat") return { type: "chat", sessionId: typeof o.sessionId === "string" ? o.sessionId : null, draft: o.draft };
  if (o?.type === "whiteboard" && typeof o.boardId === "string") return { type: "whiteboard", boardId: o.boardId };
  const n = o as { type?: string; noteId?: unknown; kind?: unknown; sessionId?: unknown; at?: ReadAt } | undefined;
  if (n?.type === "note" && typeof n.noteId === "string") return { type: "note", noteId: n.noteId, at: n.at };
  const f = (o as { file?: Partial<ViewFile> } | undefined)?.file;
  if (o?.type === "file" && f && typeof f.name === "string") return { type: "file", file: viewFileOf(f), at: n?.at };
  // (Image and web-app drafts from older versions open as web views.)
  if (n?.type === "draft" && typeof n.kind === "string")
    return { type: "draft", kind: n.kind === "assist" ? "assist" : "url", sessionId: typeof n.sessionId === "string" ? n.sessionId : null };
  if (o?.type === "terminal") {
    const t = o as { machine?: unknown; termId?: unknown };
    return {
      type: "terminal",
      ...(t.machine === null || typeof t.machine === "string" ? { machine: t.machine as string | null } : {}),
      ...(typeof t.termId === "string" ? { termId: t.termId } : {}),
    };
  }
  if (o?.type === "other" && (o as { tile?: unknown }).tile && typeof (o as { tile?: unknown }).tile === "object")
    return { type: "other", tile: (o as { tile: Record<string, unknown> }).tile };
  // v1 reserved a `channel` type; channels are sessions now.
  if (o?.type === "channel" && typeof o.channelId === "string") return { type: "chat", sessionId: o.channelId };
  return { type: "chat", sessionId: null };
}

function readSaved(serverId: string): PersistedV2 | null {
  const raw = lsGet<PersistedV2 | PersistedV1 | null>(storageKey(serverId), null);
  if (!raw || typeof raw !== "object" || !raw.panes) return null;
  const panes: Record<string, Pane> = {};
  for (const [id, p] of Object.entries(raw.panes)) panes[id] = { id, content: normalizeContent(p?.content) };
  if ((raw as PersistedV2).v === 2) {
    const r = raw as PersistedV2;
    const seen = new Set<string>();
    const workspaces = Array.from({ length: WORKSPACES }, (_, i): WsData => {
      const w = r.workspaces?.[i];
      // A tile that went missing only loses its own place, never the whole mosaic.
      const root = w && w.root && treeShape(w.root) ? pruneTree(w.root, panes, seen) : null;
      const live = leaves(root);
      return {
        root,
        focused: w?.focused && live.includes(w.focused) ? w.focused : live[0] ?? null,
        layout: w && LAYOUT_IDS.has(w.layout) ? w.layout : "dwindle",
        mfact: typeof w?.mfact === "number" ? w.mfact : 0.55,
        weights: w?.weights && typeof w.weights === "object" ? w.weights : {},
        local: w?.local === true,
        name: typeof w?.name === "string" && w.name.trim() ? w.name.trim().slice(0, 60) : undefined,
        dual: typeof w?.dual === "number" ? clamp(w.dual, 0.2, 0.8) : 0.5,
        max: live.length > 1 && live.includes(w?.max as string) ? w!.max : undefined,
      };
    });
    const sync = r.sync && typeof r.sync.version === "number" && Array.isArray(r.sync.base) ? r.sync : null;
    const held = Array.isArray(r.placeholders) ? r.placeholders.filter((id) => typeof id === "string") : [];
    const meta = Array.isArray(r.meta)
      ? Array.from({ length: WORKSPACES }, (_, i): RemoteMeta => {
          const m = r.meta![i] as RemoteMeta | undefined;
          const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
          return { id: str(m?.id), name: str(m?.name), layout: str(m?.layout) };
        })
      : undefined;
    const over = Array.isArray(r.overflow) ? r.overflow.filter((m) => m && typeof m.id === "string" && Array.isArray(m.tiles)) : [];
    const looked = Array.isArray(r.looked) ? r.looked.filter((id) => typeof id === "string") : [];
    return { v: 2, active: clamp(Number(r.active) || 0, 0, WORKSPACES - 1), workspaces, panes, sync, placeholders: held, meta, overflow: over, looked };
  }
  // Migrate v1: its single tree becomes workspace 1.
  const v1 = raw as PersistedV1;
  if (!validTree(v1.root, panes, new Set())) return null;
  const live = leaves(v1.root);
  const workspaces = Array.from({ length: WORKSPACES }, (_, i): WsData =>
    i === 0
      ? { root: v1.root, focused: live.includes(v1.focused) ? v1.focused : live[0], layout: "dwindle", mfact: 0.55, weights: {} }
      : { root: null, focused: null, layout: "dwindle", mfact: 0.55, weights: {} },
  );
  return { v: 2, active: 0, workspaces, panes };
}

/** The server whose tiling is loaded (the shared layout's sync state is kept per server). */
export const workspaceServer = () => ws.serverKey();

/** Load the saved tiling for a server (call when the active server changes). */
export function loadWorkspace(serverId: string) {
  if (ws.serverKey() === serverId) return;
  retireSignIn();
  persist.flush();
  const saved = readSaved(serverId);
  syncState = saved?.sync ?? null;
  looked = saved?.looked ?? [];
  placeholders.clear();
  for (const id of saved?.placeholders ?? []) placeholders.add(id);
  // Mosaic ids and names as the server knows them (a mosaic keeps its identity
  // across restarts, wherever it sits here).
  for (let i = 0; i < WORKSPACES; i++) remoteMeta[i] = { ...(saved?.meta?.[i] ?? {}) };
  overflow = saved?.overflow ?? [];
  tileExtra.clear();
  batch(() => {
    setCame({ quiet: true });
    ws.setServerKey(serverId);
    const panes: Record<string, Pane> = {};
    if (saved) {
      for (const w of saved.workspaces) for (const id of leaves(w.root)) panes[id] = saved.panes[id];
    }
    let workspaces = saved?.workspaces;
    // A tiling saved empty (every tile closed) stays empty: the start page shows.
    if (!workspaces || (!Object.keys(panes).length && !saved?.sync)) {
      // A new install (or nothing usable saved): one tile of its own, not
      // shared until used, and never merged against an old base.
      syncState = null;
      for (let i = 0; i < WORKSPACES; i++) remoteMeta[i] = {};
      overflow = [];
      const p = freshPane();
      panes[p.id] = p;
      placeholders.add(p.id);
      workspaces = Array.from({ length: WORKSPACES }, (_, i): WsData =>
        i === 0 ? { root: { t: "leaf", pane: p.id }, focused: p.id, layout: "dwindle", mfact: 0.55, weights: {} } : { root: null, focused: null, layout: "dwindle", mfact: 0.55, weights: {} },
      );
    }
    ws.setPanes(
      produce((d) => {
        for (const k of Object.keys(d)) delete d[k];
        Object.assign(d, panes);
      }),
    );
    ws.list.forEach((w, i) => {
      const s = workspaces![i];
      w.setRoot(s.root);
      w.setFocused(s.focused);
      w.setLayout(s.layout);
      w.setMfact(s.mfact);
      w.setWeights(s.weights);
      w.setLocal(!!s.local);
      w.setDual(s.dual ?? 0.5);
      w.setName(s.name ?? null);
      w.setMaximized(s.max ?? null);
    });
    ws.setActive(saved && workspaces === saved.workspaces ? saved.active : 0);
  });
  for (const [id, text] of Object.entries(legacyDrafts)) {
    if (!ws.panes[id]) continue;
    if (!getDraft(id)) setDraft(id, text);
    delete legacyDrafts[id];
  }
  lsSet("tessera.drafts", legacyDrafts);
  // (What was begun in a new chat whose tile went long ago isn't what the next one begins with.)
  forgetDrafts(draftsOf().filter((key) => { const [, pane, chat] = JSON.parse(key); return !chat && !ws.panes[pane]; }));
}

const commitListeners = new Set<() => void>();
/** Called after every local change to the layout (for server sync). */
export function onLayoutCommit(cb: () => void) {
  commitListeners.add(cb);
  return () => commitListeners.delete(cb);
}
let applyingRemote = false;
const commit = () => {
  forgetEmptyLocal();
  persist();
  if (!applyingRemote) for (const cb of commitListeners) cb();
  placeOverflow();
};

/**
 * Shared mosaics that had no room here (see `overflow`) move into a slot as
 * soon as one is free. Not while this device's own first tile is unused: it
 * would be replaced by the shared layout (see `placeholders`).
 */
function placeOverflow() {
  if (!overflow.length || applyingRemote || [...placeholders].some((id) => ws.panes[id])) return;
  if (!ws.list.some((w, i) => !w.local() && !w.order().length && i !== ws.active())) return;
  importMosaics(exportMosaics());
}

/**
 * A mosaic kept on this device that was emptied and left is gone: the slot
 * is free again, and a new mosaic there is shared as usual. (The mosaic on
 * screen keeps its setting while it's empty: the start page is showing it.)
 */
function forgetEmptyLocal() {
  ws.list.forEach((w, i) => {
    if (w.local() && i !== ws.active() && !w.order().length) w.setLocal(false);
  });
}

// ── sync with the server's shared mosaic layout ──────────────────────────

/**
 * Fields of shared tiles this version doesn't know (by tile id), sent back
 * unchanged so other clients' additions survive a round trip.
 */
const tileExtra = new Map<string, Record<string, unknown>>();
const KNOWN_TILE_KEYS = new Set(["id", "session_id", "board_id", "note_id"]);

/** Tiles that never leave this device: a private chat, an empty place, a file being read, a terminal, a note the server has yet to make. */
const onlyHere = (id: string) => {
  const c = ws.panes[id]?.content;
  return !!c && (isPrivatePane(id) || c.type === "draft" || c.type === "file" || c.type === "terminal" || (c.type === "note" && c.noteId.startsWith("new:")));
};
/** What a tile is on the server. */
function tileOut(id: string): MosaicTile | null {
  const p = ws.panes[id];
  if (!p || onlyHere(id)) return null;
  const extra = tileExtra.get(id);
  if (p.content.type === "other") return { ...(p.content.tile as object), id } as MosaicTile;
  if (p.content.type === "whiteboard") return { ...extra, id, board_id: p.content.boardId };
  if (p.content.type === "note") return { ...extra, id, note_id: p.content.noteId };
  if (placeholders.has(id)) {
    if (isUnusedPane(id)) return null;
    placeholders.delete(id); // used now: shared from here on
  }
  const sid = sessionOf(p);
  return sid ? { ...extra, id, session_id: sid } : { ...extra, id };
}

/**
 * What the server calls each mosaic slot: other clients (the terminal) pick
 * their own ids, names and layout names, and those must survive a round trip.
 * `layout` is kept only while it's one this app doesn't know and the user
 * hasn't picked another here.
 */
interface RemoteMeta {
  id?: string;
  name?: string;
  layout?: string;
}
export const remoteMeta: RemoteMeta[] = Array.from({ length: WORKSPACES }, () => ({}));

/**
 * Shared mosaics that found no free slot here (mosaics kept on this device
 * take slots the server doesn't know about). They stay on the server as they
 * are: sent back unchanged, never dropped.
 */
let overflow: Mosaic[] = [];

/** The local mosaics as the shared layout (without a version). */
export function exportMosaics(): Mosaic[] {
  const out: Mosaic[] = [];
  const taken = new Set([...remoteMeta.map((m) => m.id), ...overflow.map((m) => m.id)].filter(Boolean));
  ws.list.forEach((w, i) => {
    // Kept on this device only: the server never sees it.
    if (w.local()) return;
    const tiles = w.order().map(tileOut).filter((t): t is MosaicTile => !!t);
    if (!tiles.length) return;
    const keep = new Set(tiles.map((t) => t.id));
    // The desktop split tree, minus anything private.
    let tree = w.root();
    for (const id of leaves(tree)) if (!keep.has(id)) tree = removeLeaf(tree, id);
    const meta = remoteMeta[i];
    let id = meta.id;
    if (!id) {
      id = String(i + 1);
      if (taken.has(id)) id = `m${i + 1}-${uid("")}`;
      taken.add(id);
    }
    out.push({
      id,
      name: w.name() ?? meta.name ?? `Mosaic ${i + 1}`,
      layout: meta.layout ?? w.layout(),
      tiles,
      geometry: { tree, mfact: w.mfact(), weights: w.weights(), focused: keep.has(w.focused() ?? "") ? w.focused() : null },
    });
  });
  for (const m of overflow) if (!out.some((x) => x.id === m.id)) out.push(m);
  return out;
}

/**
 * The tile being typed in (focused, its composer focused, with something in
 * it): a change from another device never takes it away. An empty composer
 * that merely has the focus (a new chat focuses it) doesn't count, or a tile
 * closed elsewhere would keep coming back.
 */
export function typingPane(): string | null {
  const f = ws.cur().focused();
  if (!f || isPrivatePane(f)) return null;
  const typing = !!document.activeElement?.closest?.(`[data-pane-id="${f}"] textarea`);
  return typing && !!getDraft(f).trim() ? f : null;
}

/** Only the shape of a split tree (leaf ids are checked against the tile list separately). */
function treeShape(n: unknown, depth = 0): n is LayoutNode {
  if (!n || typeof n !== "object" || depth > 64) return false;
  const o = n as LayoutNode;
  if (o.t === "leaf") return typeof o.pane === "string" && !!o.pane;
  return o.t === "split" && typeof o.ratio === "number" && (o.dir === "h" || o.dir === "v") && treeShape(o.a, depth + 1) && treeShape(o.b, depth + 1);
}

/**
 * A new tile's place. Where one or two show at a time, and in a layout with places of its own, only the order counts:
 * right after `near`. `there`: it stands beside `near` in any case.
 */
const put = (root: LayoutNode | null, id: string, near: string | null, there = false, kind: LayoutKind = "dwindle"): LayoutNode =>
  kind !== "dwindle" || ws.mode() !== "tile"
    ? insertAt(root, near, id, "h", true)
    : (there && untrack(tileParts.get)?.beside(root, id, near, ws.areaSize())) || added(root, id, near, ws.areaSize(), READ);

/**
 * Fit a stored split tree to the actual tiles. Other clients (the terminal)
 * and the server add and remove tiles without touching `geometry`: splits of
 * missing tiles go, and a new one is placed like one opened here, beside the
 * tile before it in any case when `shown` (an agent's board beside its chat).
 */
function reconcileTree(g: unknown, ids: string[], shown: Set<string>): LayoutNode | null {
  if (!treeShape(g)) return flow(ids, ws.areaSize());
  let root: LayoutNode | null = g;
  const want = new Set(ids);
  const seen = new Set<string>();
  for (const id of leaves(root)) {
    if (!want.has(id) || seen.has(id)) root = removeLeaf(root, id);
    seen.add(id);
  }
  const have = new Set(leaves(root));
  ids.forEach((id, k) => {
    if (have.has(id)) return;
    root = put(root, id, ids[k - 1] ?? null, shown.has(id));
    have.add(id);
  });
  return root;
}

/**
 * Replace the local mosaics with the shared layout. Private tiles (which the
 * server never stores) stay where they were. So does a phone's start page
 * (`known`: this device had a layout before; a new one takes what is there).
 */
export function importMosaics(mosaics: Mosaic[], known = true) {
  // Mosaics kept on this device take their slots and tiles out of the game. So does the new chat a computer started with, until it is used.
  const isLocal = (i: number) => ws.list[i].local() || (known && i === ws.active() && ws.mode() !== "mobile" && !remoteMeta[i].id && placeholders.has(ws.list[i].order().join()));
  const localTiles = new Set(ws.list.flatMap((w, i) => (isLocal(i) ? w.order() : [])));
  // A board made from a tile spawned here keeps that tile: the one the server
  // added beside its chat is dropped (and goes from the layout on our next push).
  const spawnedElsewhere = (t: MosaicTile) => {
    const own = typeof t.board_id === "string" ? spawned.get(t.board_id) : undefined;
    if (!own) return false;
    const c = ws.panes[own]?.content;
    if (own === t.id || c?.type !== "whiteboard" || c.boardId !== t.board_id) {
      spawned.delete(t.board_id!); // the server has ours now (or it's gone)
      return false;
    }
    return true;
  };
  // A tile id can only live in one mosaic (first one wins).
  const claimed = new Set<string>();
  mosaics = mosaics.map((m) => ({
    ...m,
    tiles: m.tiles.filter((t) => typeof t.id === "string" && !!t.id && !localTiles.has(t.id) && !deletedChats.has(t.session_id ?? "") && !spawnedElsewhere(t) && !claimed.has(t.id) && !!claimed.add(t.id)),
  }));
  // One board, one tile (and one note, one tile): two arrive when this device
  // opened one while the server was adding its own (a slow connection, a
  // merge). The one already here wins; the other goes from the layout on our
  // next push. So does a chat's second tile in the same mosaic, opened on two
  // devices at one moment: there the first one stays, the same on each of them
  // (or the one that is being written in).
  const typing = typingPane();
  const thing = (t: MosaicTile, m: Mosaic) =>
    typeof t.board_id === "string" ? `b:${t.board_id}` : typeof t.note_id === "string" ? `n:${t.note_id}` : typeof t.session_id === "string" ? `c:${m.id}:${t.session_id}` : "";
  const winner = new Map<string, string>();
  for (const m of mosaics)
    for (const t of m.tiles) {
      const k = thing(t, m), cur = winner.get(k);
      if (k && (!cur || (t.session_id ? t.id === typing : !ws.panes[cur] && ws.panes[t.id]))) winner.set(k, t.id);
    }
  mosaics = mosaics.map((m) => ({ ...m, tiles: m.tiles.filter((t) => (winner.get(thing(t, m)) ?? t.id) === t.id) }));
  const slots = new Map<number, Mosaic>();
  const rest: Mosaic[] = [];
  const placed = new Set<Mosaic>();
  // A mosaic stays in its slot: by the id it had here, then by number.
  for (const m of mosaics) {
    const i = remoteMeta.findIndex((x, k) => x.id === m.id && !isLocal(k));
    if (i >= 0 && !slots.has(i)) {
      slots.set(i, m);
      placed.add(m);
    }
  }
  for (const m of mosaics) {
    if (placed.has(m)) continue;
    const n = Number(m.id);
    if (Number.isInteger(n) && n >= 1 && n <= WORKSPACES && !slots.has(n - 1) && !isLocal(n - 1)) slots.set(n - 1, m);
    else rest.push(m);
  }
  const unplaced: Mosaic[] = [];
  for (const m of rest) {
    let i = 0;
    while (i < WORKSPACES && (slots.has(i) || isLocal(i))) i++;
    if (i < WORKSPACES) slots.set(i, m);
    else unplaced.push(m);
  }
  // No room here (mosaics kept on this device fill the slots): keep them as they are.
  overflow = unplaced;
  const incoming = claimed;
  const onStart = (id: string, m?: Mosaic) => known && (ws.mode() === "mobile" || !m?.tiles.length) && id === ws.cur().focused() && placeholders.has(id);
  const before = new Set(Object.keys(ws.panes));
  // The mosaic on screen had tiles before this (see below).
  const hadTiles = ws.cur().order().length > 0;
  // Shared mosaics that land in a slot empty until now, and whether they came
  // without a layout (the server made it up to hold a board; see placeBesideChat).
  const arrived = new Map<number, boolean>();
  ws.list.forEach((w, i) => {
    const m = slots.get(i);
    if (m && !w.local() && !w.order().length) arrived.set(i, m.geometry == null);
  });
  applyingRemote = true;
  try {
    batch(() => {
      setCame({ quiet: true });
      const keepPanes = new Set<string>();
      ws.list.forEach((w, i) => {
        if (isLocal(i)) {
          for (const id of w.order()) keepPanes.add(id);
          return;
        }
        const m = slots.get(i);
        remoteMeta[i] = m ? { id: m.id, name: m.name, layout: LAYOUT_IDS.has(m.layout as LayoutKind) ? undefined : m.layout } : {};
        // A name someone gave it (a default "Mosaic N" says nothing: the number here may differ).
        w.setName(m && m.name?.trim() && !DEFAULT_NAME.test(m.name.trim()) ? m.name.trim().slice(0, 60) : null);
        // The tile being typed in is never taken away.
        const privateHere = w.order().filter((id) => onlyHere(id) || onStart(id, m) || (id === typing && !incoming.has(id)));
        const tiles = m?.tiles ?? [];
        for (const t of tiles) {
          keepPanes.add(t.id);
          const cur = ws.panes[t.id];
          if (t.id === typing && cur) continue;
          const raw = t as unknown as Record<string, unknown>;
          const extra = Object.fromEntries(Object.entries(raw).filter(([k]) => !KNOWN_TILE_KEYS.has(k)));
          const known = typeof t.session_id === "string" || typeof t.board_id === "string" || typeof t.note_id === "string";
          if (Object.keys(extra).length) tileExtra.set(t.id, extra);
          else tileExtra.delete(t.id);
          if (typeof t.note_id === "string") {
            if (cur?.content.type !== "note" || cur.content.noteId !== t.note_id) ws.setPanes(t.id, { id: t.id, content: { type: "note", noteId: t.note_id } });
            continue;
          }
          if (typeof t.board_id === "string") {
            if (cur?.content.type !== "whiteboard" || cur.content.boardId !== t.board_id) ws.setPanes(t.id, { id: t.id, content: { type: "whiteboard", boardId: t.board_id } });
            continue;
          }
          if (!known && Object.keys(extra).length) {
            // Something newer than this app: keep it exactly, show a placeholder.
            tileExtra.delete(t.id);
            if (cur?.content.type !== "other" || JSON.stringify(cur.content.tile) !== JSON.stringify(raw)) ws.setPanes(t.id, { id: t.id, content: { type: "other", tile: { ...raw } } });
            continue;
          }
          const sid = t.session_id ?? null;
          if (!cur || cur.content.type !== "chat" || cur.content.sessionId !== sid) {
            ws.setPanes(t.id, { id: t.id, content: { type: "chat", sessionId: sid, draft: cur?.content.type === "chat" && !sid ? cur.content.draft : undefined } });
          }
        }
        for (const id of privateHere) keepPanes.add(id);
        const ids = tiles.map((t) => t.id);
        const g = (m?.geometry ?? {}) as { tree?: unknown; mfact?: unknown; weights?: unknown; focused?: unknown };
        const was = w.root()!;
        let root: LayoutNode | null = ids.length ? reconcileTree(g.tree, ids, new Set(tiles.filter((t) => t.board_id || t.note_id).map((t) => t.id))) : null;
        for (const id of privateHere) root = untrack(tileParts.get)?.putBack(root, was, id) ?? insertAt(root, null, id, "h", true);
        const live = leaves(root);
        w.setRoot(root);
        if (m && LAYOUT_IDS.has(m.layout as LayoutKind)) w.setLayout(m.layout as LayoutKind);
        if (typeof g.mfact === "number") w.setMfact(g.mfact);
        if (g.weights && typeof g.weights === "object") w.setWeights(g.weights as Record<string, number>);
        const f = w.focused();
        if (!f || !live.includes(f)) {
          // (The chat I am in, in the tile another device opened for it.)
          const chat = sessionOf(ws.panes[f ?? ""]), its = chat && live.find((id) => sessionOf(ws.panes[id]) === chat);
          w.setFocused(its || (typeof g.focused === "string" && live.includes(g.focused) ? g.focused : live[0] ?? null));
          if (its && w.maximized() === f) w.setMaximized(its);
        }
        if (w.maximized() && !live.includes(w.maximized()!)) passOn(w);
      });
      ws.setPanes(
        produce((d) => {
          for (const id of Object.keys(d)) if (!keepPanes.has(id)) delete d[id];
        }),
      );
      for (const id of [...tileExtra.keys()]) if (!keepPanes.has(id)) tileExtra.delete(id);
      // A mosaic this change emptied (its tiles were closed or moved on another
      // device) hands the screen to one that has tiles. A new empty mosaic you
      // opened yourself stays: nothing another device does takes you from it.
      if (hadTiles && !ws.cur().order().length) {
        const firstUsed = ws.list.findIndex((w) => w.order().length);
        if (firstUsed >= 0) ws.setActive(firstUsed);
      }
      // Everything closed everywhere: the start page shows (no tile is invented,
      // it would only come back as a new shared tile).
      for (const id of [...placeholders]) if (!ws.panes[id]) placeholders.delete(id);
    });
    persist();
  } finally {
    applyingRemote = false;
  }
  for (const id of Object.keys(ws.panes)) if (!before.has(id)) look(id);
  forgetEmptyLocal();
  // Whiteboards that just arrived belong beside their chat (see placeBesideChat).
  const fresh = Object.values(ws.panes).filter((p) => (p.content.type === "whiteboard" || p.content.type === "note") && !before.has(p.id));
  if (fresh.length) queueMicrotask(() => fresh.forEach((p) => placeBesideChat(p.id, true, arrived)));
}

/**
 * The server puts a new whiteboard's tile after its chat's tile, or at the
 * end of the first mosaic when it can't find one (the chat started a moment
 * ago on this device). When the chat is in the mosaic on screen and the
 * board landed in another one, move the board beside the chat — a normal
 * layout change that syncs. Only for what an agent put up: a tile the user
 * made is where its device put it.
 */
function placeBesideChat(id: string, retry = true, arrived?: Map<number, boolean>) {
  const c = ws.panes[id]?.content;
  if (c?.type !== "whiteboard" && c?.type !== "note") return;
  // Who showed it, and when: a board, or a note an agent showed (`note` with `show`).
  const b = c.type === "whiteboard" ? state.boards[c.boardId] : state.notes[c.noteId];
  if (!b) {
    // Its board_updated / note_updated may still be on the way.
    if (retry) setTimeout(() => placeBesideChat(id, false, arrived), 500);
    return;
  }
  if (!b.session_id || Date.now() - b.created_at > 2 * 60_000) return; // only ones just put up, by a chat
  // What the user made or opened is where their device put it (a web view
  // spawned in a mosaic of its own, a page they asked for, one opened from its
  // card: a device's tiles are called p_…): no other device moves it, however
  // its chat happens to be open there.
  if (b.by_user || id.startsWith("p_")) return;
  const info = state.sessions[b.session_id]?.info;
  const root = info?.kind === "subagent" && info.parent_id ? info.parent_id : b.session_id;
  const chat = paneShowing(root);
  const to = chat ? ws.owner().get(chat) : undefined;
  const from = ws.owner().get(id);
  if (!chat || to === undefined || from === undefined || to === from || to !== ws.active()) return;
  const src = ws.list[from];
  const dst = ws.list[to];
  if (dst.order().length >= MAX_PANES) return;
  batch(() => {
    setCame({ quiet: true });
    const idx = src.order().indexOf(id);
    src.setRoot((root) => removeLeaf(root, id));
    if (src.focused() === id) {
      const next = src.order();
      src.setFocused(next[clamp(idx - 1, 0, next.length - 1)] ?? next[0] ?? null);
    }
    if (src.maximized() === id) passOn(src);
    const moved = arriving(dst, src, id);
    dst.setRoot((root) => put(root, moved, chat, true));
  });
  // The chat's only tile is in a mosaic kept on this device, so the server
  // made a mosaic up for the board ("Main": the chat and the board, no layout
  // of its own). With the board beside the chat here, that mosaic holds
  // nothing new: it goes, instead of lingering as an empty or duplicate one.
  // Only a mosaic that arrived just now in an empty slot, never one of yours.
  const left = src.order();
  const bare = arrived?.get(from);
  if (bare !== undefined && (!left.length || (bare && left.every((p) => sessionOf(ws.panes[p]) === root)))) {
    deleteWorkspace(from);
    return;
  }
  commit();
}

/** Boards made from a tile spawned on this device (board id → that tile), until the server has that tile. */
const spawned = new Map<string, string>();

/**
 * A spawned tile got its content: it shows the new board from now on, right
 * where it was spawned. The tile the server put beside the board's chat (if
 * it arrived already) closes; one arriving later is dropped (see importMosaics).
 */
export function adoptSpawnedBoard(paneId: string, boardId: string) {
  if (!ws.panes[paneId]) return;
  spawned.set(boardId, paneId);
  const other = Object.values(ws.panes).find((p) => p.id !== paneId && p.content.type === "whiteboard" && p.content.boardId === boardId);
  setPaneContent(paneId, { type: "whiteboard", boardId });
  if (other) closePane(other.id, false);
}

/**
 * Delete a mosaic: its tiles close, the chats stay (they remain in the
 * sidebar). The active mosaic moves to a neighbour that still has tiles.
 */
export function deleteWorkspace(index: number) {
  const w = ws.list[index];
  if (!w) return;
  const ids = w.order();
  for (const id of ids) keeper?.(id, w);
  remoteMeta[index] = {};
  batch(() => {
    forgetDrafts(ids.flatMap(tileDrafts));
    w.setRoot(null);
    w.setFocused(null);
    w.setMaximized(null);
    w.setWeights({});
    w.setLocal(false);
    w.setDual(0.5);
    w.setName(null);
    ws.setPanes(
      produce((d) => {
        for (const id of ids) delete d[id];
      }),
    );
    if (ws.active() === index) {
      const next = ws.list.findIndex((x, i) => i !== index && x.order().length);
      if (next >= 0) ws.setActive(next);
      else startPage(w);
    }
  });
  commit();
}

// ── mosaics kept on this device ──────────────────────────────────────────

/**
 * Give tiles new ids (their drafts, focus and sizes follow). A mosaic kept on
 * this device holds its own copies: the ids the server knew stay with the
 * shared layout, so a change made elsewhere at the same moment can never
 * bring a tile back here twice, or take one away.
 */
function rekey(w: WsSig, ids: string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const id of ids) if (ws.panes[id]) map.set(id, uid("p_"));
  if (!map.size) return map;
  const to = (id: string | null) => (id && map.get(id)) || id;
  batch(() => {
    ws.setPanes(
      produce((d) => {
        for (const [a, b] of map) {
          d[b] = { id: b, content: JSON.parse(JSON.stringify(d[a].content)) };
          delete d[a];
        }
      }),
    );
    w.setRoot((root) => (root ? mapTree(root, (n) => (n.t === "leaf" && map.has(n.pane) ? { t: "leaf", pane: map.get(n.pane)! } : n)) : root));
    w.setFocused((f) => to(f));
    w.setMaximized((m) => to(m));
    w.setWeights((m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [to(k)!, v])));
  });
  for (const [a, b] of map) {
    moveDrafts(a, b);
    if (placeholders.delete(a)) placeholders.add(b);
    tileExtra.delete(a);
  }
  return map;
}

/** A tile moving from `from` into `to`: into a mosaic kept here, it becomes this device's own copy. */
function arriving(to: WsSig, from: WsSig, id: string): string {
  if (!to.local() || from.local()) return id;
  // Not in any tree right now (it's between mosaics): swap its id directly.
  const b = uid("p_");
  const p = ws.panes[id];
  if (!p) return id;
  ws.setPanes(
    produce((d) => {
      d[b] = { id: b, content: JSON.parse(JSON.stringify(d[id].content)) };
      delete d[id];
    }),
  );
  moveDrafts(id, b);
  if (placeholders.delete(id)) placeholders.add(b);
  tileExtra.delete(id);
  from.setWeights((m) => {
    if (!(id in m)) return m;
    const next = { ...m };
    delete next[id];
    return next;
  });
  return b;
}

/**
 * Keep a mosaic on this device only, or share it again. Kept here, it leaves
 * the shared layout (your other devices no longer show it) and changes to it
 * stay here; shared again, it's sent to them as a new mosaic.
 */
export function setMosaicLocal(index: number, on: boolean) {
  const w = ws.list[index];
  if (!w || w.local() === on) return;
  const focusedHere = index === ws.active() && !!document.activeElement?.closest?.(".pane textarea");
  let map = new Map<string, string>();
  batch(() => {
    if (on) map = rekey(w, w.order());
    w.setLocal(on);
    // Shared again: a mosaic of its own on the server, never merged into
    // one another device just made in the same place.
    remoteMeta[index] = on ? {} : { id: `m${index + 1}-${uid("")}` };
  });
  commit();
  // The tiles were set again under their new ids: keep typing where you were.
  if (focusedHere && map.size) focusComposer(w.focused());
}

const DEFAULT_NAME = /^Mosaic \d+$/;

/** Name a mosaic ("" or null: back to "Mosaic N"). Shared mosaics share the name. */
export function setMosaicName(index: number, name: string | null) {
  const w = ws.list[index];
  if (!w) return;
  const v = name?.trim().slice(0, 60) || null;
  const next = v && !DEFAULT_NAME.test(v) ? v : null;
  if (next === w.name()) return;
  w.setName(next);
  remoteMeta[index].name = next ?? undefined;
  commit();
}

/** Two-up (foldables): how much of a pair's width the first, third, fifth… tile takes (double-tap the handle for half and half). */
export function setDualRatio(ratio: number, index = ws.active()) {
  const w = ws.list[index];
  if (!w) return;
  w.setDual(clamp(ratio, 0.2, 0.8));
  persist();
}

// ── closing animation ghosts ─────────────────────────────────────────────

export interface Ghost {
  id: string;
  rect: Rect;
}
const [ghosts, setGhosts] = createSignal<Ghost[]>([]);
export { ghosts };
export const forgetGhost = (g: Ghost) => setGhosts((l) => l.filter((x) => x !== g));

// ── operations ───────────────────────────────────────────────────────────

const wsOf = (paneId: string) => ws.list[ws.owner().get(paneId) ?? -1];

/** Tiles that have stood side by side before the person's eyes, however small. */
const stoodSo = new Set<string>();
createRoot(() => createComputed(() => {
  if (ws.mode() === "tile" && !ws.cur().maximized()) for (const id of ws.cur().order()) stoodSo.add(id);
}));

/**
 * The tile that had the whole screen is gone. The others are back if they stood side by side before, or can be read so.
 * Else the one that was looked at before it comes up the same way. (On a foldable the next one does: one at a time.)
 */
const passOn = (w: WsSig) => {
  const all = w.order();
  if (sideBySide(w)) return void w.setMaximized(null);
  if (ws.mode() === "tile") w.setFocused(looked.findLast((id) => all.includes(id)) ?? w.focused());
  w.setMaximized(all.length > 1 ? w.focused() : null);
};
/** Its tiles can stand so: they did before, or can be read. */
export const sideBySide = (w = ws.cur()) => {
  const all = w.order(), kind = w.layout(), area = ws.areaSize();
  return ws.mode() === "tile" && (kind === "monocle" || all.every((id) => stoodSo.has(id)) || roomy(computeGeometry(kind, standing(w), all, w.mfact(), w.weights(), area), { panes: new Map(), dividers: [] }, area, READ));
};

/**
 * Every time a tile is gone to, also the one that is active already: the keyboard goes there too (lib/hoverType.ts).
 * `quiet`: only if nobody has it. The person's hand is in the tile already, or the tiles changed without them.
 */
const [came, setCame] = createSignal<{ quiet: boolean }>({ quiet: true });
export { came };

export function focusPane(id: string, quiet = false) {
  const i = ws.owner().get(id);
  if (i === undefined) return;
  const w = ws.list[i];
  batch(() => {
    setCame({ quiet });
    if (ws.active() !== i) ws.setActive(i);
    w.setFocused(id);
    if (w.maximized() && w.maximized() !== id) w.setMaximized(id);
  });
  commit();
}

/** The tree as it stands on the screen: what changes it goes on from what is seen. */
const standing = (w: WsSig) => (ws.mode() === "tile" ? forScreen(w.root(), ws.areaSize()) : w.root());

/** Which tiles were looked at, the last one last. (One that comes from another device: when it came.) */
let looked: string[] = [];
const look = (id: string) => { looked = [...looked.filter((x) => x !== id && ws.panes[x]), id]; };
createRoot(() => createComputed(() => {
  const id = ws.cur().focused();
  if (id) untrack(() => look(id));
}));

/** Where nine tiles stand already, one makes room for one more: a new chat nobody has used, else the one looked at the longest
    ago, and that comes back with "Reopen closed tile". Never the one in front or the one it goes beside (`near`), a private
    chat, which ends when it is closed, one with something begun in it or one that waits for the person: if there is no other,
    one more stands there. */
export const givesWay = (w: WsSig, near?: string | null): string | undefined =>
  w.order().length < MAX_PANES ? undefined
    : w.order().find(isUnusedPane)
      ?? w.order().filter((id) => id !== w.focused() && id !== near && !isPrivatePane(id) && !holds(draftIdentity(id)) && paneState(id)?.kind !== "needs").sort((a, b) => looked.indexOf(a) - looked.indexOf(b))[0];

/** So much room a chat needs to be read: a phone's width, and half of what a tablet's own bars leave of its height. */
export const READ = { w: 400, h: 330 };

/**
 * Open a new tile on the active workspace: whatever a press opens comes here, and nothing that stands there goes for it.
 * It goes where all of them keep the best shape (lib/arrange.ts); `zone` places it on that side of `target` (the focused
 * tile) instead, "beside" on whichever side of it has more room. Where they would get too small to be read it stands alone
 * in front of the others, as one whose header was pressed twice: on this device only, the rest is the same everywhere.
 * `small`: side by side all the same, the person asked for that (so does a side of its own).
 */
export function openPane(
  content: PaneContent = { type: "chat", sessionId: null },
  target: string | null = workspace.focused(),
  zone?: DropZone | "beside",
  identityPane?: string,
  small?: boolean,
): string {
  const w = ws.cur(), n = w.order().length, kind = w.layout(), tiled = ws.mode() === "tile";
  const out = givesWay(w, target);
  const pane: Pane = { id: identityPane ?? uid('p_'), content };
  const root = standing(w), side = zone !== "beside" && zone !== "center" ? zone : undefined;
  const tree = side ? insertAt(root, target, pane.id, side) : out && tiled ? insertAt(root, out, pane.id, "h", true) : put(root, pane.id, target, zone === "beside", kind);
  const at = (t: LayoutNode | null) => computeGeometry(kind, t, leaves(t), w.mfact(), w.weights(), ws.areaSize());
  // (One behind the other they need no room.)
  const alone = n > 0 && tiled && kind !== "monocle" && !roomy(at(out ? removeLeaf(tree, out) : tree), at(root), ws.areaSize(), READ);
  batch(() => {
    ws.setPanes(pane.id, pane);
    w.setRoot(tree);
    w.setFocused(pane.id);
    // One over the whole screen already: the new one comes up the same way.
    w.setMaximized((m) => (!(tiled && (side || small)) && (alone || (m && n > 1)) ? pane.id : null));
    if (out) {
      w.setWeights((m) => (m[out] ? { ...m, [pane.id]: m[out] } : m));
      closePane(out, true, false);
    }
  });
  commit();
  return pane.id;
}

/** Keeps what a tile shows before it goes, for "Reopen closed tile" (lib/reopen.ts says how, once it is loaded). `stays`: only something else takes its place in the tile. */
let keeper: ((id: string, w: WsSig, stays?: boolean) => void) | undefined;
export const setKeeper = (f: typeof keeper) => { keeper = f; };

/** Without `keep` it isn't a person who closes it: nobody will want it back. Without `fades` something else stands there at once. */
export function closePane(id: string | null = workspace.focused(), keep = true, fades = true) {
  if (!id) return;
  const w = wsOf(id);
  if (!w) return;
  if (keep) keeper?.(id, w);
  const order = w.order();
  const idx = order.indexOf(id);
  const rect = fades && ws.list.indexOf(w) === ws.active() ? ws.geometry().panes.get(id) : undefined;
  batch(() => {
    forgetDrafts(tileDrafts(id));
    w.setRoot((root) => removeLeaf(root, id));
    ws.setPanes(produce((d) => void delete d[id]));
    w.setWeights((m) => {
      if (!(id in m)) return m;
      const next = { ...m };
      delete next[id];
      return next;
    });
    if (w.focused() === id) {
      const next = w.order();
      w.setFocused(next[clamp(idx - 1, 0, next.length - 1)] ?? next[0] ?? null);
    }
    if (w.maximized() === id) passOn(w);
  });
  if (rect && ws.mode() === "tile" && order.length > 1 && !reducedMotion()) {
    const g = { id, rect };
    setGhosts((l) => [...l, g]);
  }
  tileExtra.delete(id);
  placeholders.delete(id);
  commit();
}

export function swapPanes(a: string, b: string) {
  if (a === b) return;
  const w = wsOf(a);
  if (!w || w !== wsOf(b)) return;
  w.setRoot((root) =>
    root
      ? mapTree(root, (n) => {
          if (n.t !== "leaf") return n;
          if (n.pane === a) return { t: "leaf", pane: b };
          if (n.pane === b) return { t: "leaf", pane: a };
          return n;
        })
      : root,
  );
  commit();
}

/** Move tile `id` next to `target` (same workspace), on the side given by `zone`. */
export function movePane(id: string, target: string, zone: DropZone) {
  if (id === target) return;
  if (zone === "center") {
    swapPanes(id, target);
    return;
  }
  const w = wsOf(target);
  if (!w || w !== wsOf(id)) return;
  w.setRoot(insertAt(removeLeaf(standing(w), id), target, id, zone));
  focusPane(id);
}

/** Move tile `id` to position `to` in its mosaic's order (the mobile overview). */
export function reorderPane(id: string, to: number) {
  const w = wsOf(id);
  if (!w) return;
  const order = w.order();
  const from = order.indexOf(id);
  if (from < 0 || to === from) return;
  const rest = order.filter((x) => x !== id);
  const idx = clamp(to, 0, rest.length);
  w.setRoot((root) => {
    const without = removeLeaf(root, id);
    if (!rest.length) return insertAt(without, null, id, "h", true);
    return idx < rest.length ? insertAt(without, rest[idx], id, "left", true) : insertAt(without, rest[rest.length - 1], id, "right", true);
  });
  commit();
}

/** Move a tile to another workspace. `follow` switches there too. */
export function moveToWorkspace(id: string | null, index: number, follow = true) {
  if (!id || index < 0 || index >= WORKSPACES) return;
  const from = wsOf(id);
  const to = ws.list[index];
  if (!from || from === to) return;
  if (to.order().length >= MAX_PANES) return void toast({ level: "info", message: `Mosaic ${index + 1} is full` });
  batch(() => {
    const idx = from.order().indexOf(id);
    from.setRoot((root) => removeLeaf(root, id));
    if (from.focused() === id) {
      const next = from.order();
      from.setFocused(next[clamp(idx - 1, 0, next.length - 1)] ?? next[0] ?? null);
    }
    if (from.maximized() === id) passOn(from);
    const moved = arriving(to, from, id);
    to.setRoot((root) => put(root, moved, to.focused()));
    to.setFocused(moved);
    look(moved);
    to.setMaximized(null);
    if (ws.mode() === "tile") passOn(to);
    if (follow) ws.setActive(index);
  });
  if (!follow) toast({ level: "info", message: `Moved to “${workspace.titleOf(index)}”`, timeout: 1800 });
  commit();
}

export function switchWorkspace(index: number) {
  if (index < 0 || index >= WORKSPACES || index === ws.active()) return;
  ws.setActive(index);
  commit();
}

/** Workspaces worth showing: those with tiles, plus the active one. */
export function usedWorkspaces(): number[] {
  const out: number[] = [];
  for (let i = 0; i < WORKSPACES; i++) if (ws.list[i].order().length || i === ws.active()) out.push(i);
  return out;
}

/** The lowest-numbered workspace with no tiles (other than the active one), or -1. */
export function firstFreeWorkspace(): number {
  for (let i = 0; i < WORKSPACES; i++) if (!ws.list[i].order().length && i !== ws.active()) return i;
  return -1;
}

/** Open a fresh workspace (the next free number). */
export function newWorkspace(): number {
  const i = firstFreeWorkspace();
  if (i < 0) {
    toast({ level: "info", message: `All ${WORKSPACES} mosaics are in use.` });
    return -1;
  }
  switchWorkspace(i);
  return i;
}

export function setLayoutKind(kind: LayoutKind, index = ws.active()) {
  const w = ws.list[index];
  remoteMeta[index].layout = undefined;
  batch(() => {
    // Chosen once more, the automatic one lets go of what was arranged by hand.
    if (kind === "dwindle" && w.layout() === kind) w.setRoot(flow(w.order(), ws.areaSize()));
    w.setLayout(kind);
    w.setMaximized(null);
  });
  commit();
}

export function cycleLayout(step = 1) {
  const i = LAYOUTS.findIndex((l) => l.id === workspace.layoutKind());
  const next = LAYOUTS[(i + step + LAYOUTS.length) % LAYOUTS.length];
  setLayoutKind(next.id);
  toast({ level: "info", message: `Layout: ${next.label}`, timeout: 1200 });
}

/** Set a divider's ratio (a split of the tree, master factor or neighbour weights). `auto`: nobody's, it is even again. */
export function setDividerRatio(target: DividerTarget, ratio: number, auto?: true) {
  const w = ws.cur();
  if (target.kind === "split") {
    const has = (n: LayoutNode | null): boolean => n?.t === "split" && (n.id === target.id || has(n.a) || has(n.b));
    // (What this screen shows otherwise than it was arranged is arranged anew here.)
    const shown = standing(w), root = has(shown) ? shown : flow(w.order(), ws.areaSize());
    w.setRoot(mapTree(root!, (n) => (n.t === "split" && n.id === target.id ? { ...n, ratio, auto } : n)));
  } else if (target.kind === "mfact") {
    w.setMfact(ratio);
  } else {
    w.setWeights((m) => {
      const sum = (m[target.a] ?? 1) + (m[target.b] ?? 1);
      return { ...m, [target.a]: sum * ratio, [target.b]: sum * (1 - ratio) };
    });
  }
  commit();
}

/** Double-click on a divider: even out. */
export function equalizeDivider(target: DividerTarget) {
  const w = ws.cur();
  if (target.kind === "weights") w.setWeights({});
  else setDividerRatio(target, target.kind === "mfact" ? 0.55 : 0.5, true);
  commit();
}

/** Keyboard resize of the focused tile: grow/shrink by moving its nearest edge. */
export function resizeFocused(dir: Direction, stepPx = 48) {
  const id = workspace.focused();
  if (!id || ws.mode() !== "tile") return;
  const geo = ws.geometry();
  const r = geo.panes.get(id);
  if (!r) return;
  const horizontal = dir === "left" || dir === "right";
  const grow = dir === "right" || dir === "down";
  const eps = 1e-4;
  const area = ws.areaSize();
  const edge = (d: DividerGeom) => (d.dir === "h" ? d.parent.x + d.parent.w * d.ratio : d.parent.y + d.parent.h * d.ratio);
  const candidates = geo.dividers.filter((d) => {
    if ((d.dir === "h") !== horizontal) return false;
    const overlap = horizontal
      ? Math.min(r.y + r.h, d.parent.y + d.parent.h) - Math.max(r.y, d.parent.y)
      : Math.min(r.x + r.w, d.parent.x + d.parent.w) - Math.max(r.x, d.parent.x);
    return overlap > eps;
  });
  const far = horizontal ? r.x + r.w : r.y + r.h;
  const near = horizontal ? r.x : r.y;
  const after = candidates.find((d) => Math.abs(edge(d) - far) < eps);
  const before = candidates.find((d) => Math.abs(edge(d) - near) < eps);
  const d = after ?? before;
  if (!d) return;
  const total = (horizontal ? d.parent.w * area.w : d.parent.h * area.h) || 1;
  // Moving the far edge outward grows; moving the near edge outward (toward 0) grows too.
  const sign = (d === after ? 1 : -1) * (grow ? 1 : -1);
  setDividerRatio(d.target, clamp(d.ratio + (sign * stepPx) / total, 0.1, 0.9));
}

// ── snapping (Windows-style): dragging a tile to a side or corner ─────────

/** A snap layout: a split tree whose leaves are numbered slots. */
export type SnapNode = { s: number } | { dir: SplitDir; ratio: number; a: SnapNode; b: SnapNode };
export interface SnapLayout {
  id: string;
  label: string;
  tree: SnapNode;
}
const slot = (s: number): SnapNode => ({ s });
const sp = (dir: SplitDir, ratio: number, a: SnapNode, b: SnapNode): SnapNode => ({ dir, ratio, a, b });
const HALVES: SnapLayout = { id: "halves", label: "Side by side", tree: sp("h", 0.5, slot(0), slot(1)) };
const QUARTERS: SnapLayout = { id: "grid", label: "Four quarters", tree: sp("v", 0.5, sp("h", 0.5, slot(0), slot(1)), sp("h", 0.5, slot(2), slot(3))) };
const ROWS: SnapLayout = { id: "rows", label: "Above and below", tree: sp("v", 0.5, slot(0), slot(1)) };

/** Snapping a tile to the side or corner of the mosaic (dragging it there): which layout, which slot. */
export type SnapRegion = "left" | "right" | "top" | "bottom" | "tl" | "tr" | "bl" | "br";
const REGION: Record<SnapRegion, [SnapLayout, number]> = {
  left: [HALVES, 0],
  right: [HALVES, 1],
  top: [ROWS, 0],
  bottom: [ROWS, 1],
  tl: [QUARTERS, 0],
  tr: [QUARTERS, 1],
  bl: [QUARTERS, 2],
  br: [QUARTERS, 3],
};

/** Where a slot of a snap layout sits (fractions of the mosaic). */
export function snapSlotRect(tree: SnapNode, want: number, r: Rect = FULL): Rect | null {
  if ("s" in tree) return tree.s === want ? r : null;
  const [ra, rb]: [Rect, Rect] =
    tree.dir === "h"
      ? [{ x: r.x, y: r.y, w: r.w * tree.ratio, h: r.h }, { x: r.x + r.w * tree.ratio, y: r.y, w: r.w * (1 - tree.ratio), h: r.h }]
      : [{ x: r.x, y: r.y, w: r.w, h: r.h * tree.ratio }, { x: r.x, y: r.y + r.h * tree.ratio, w: r.w, h: r.h * (1 - tree.ratio) }];
  return snapSlotRect(tree.a, want, ra) ?? snapSlotRect(tree.b, want, rb);
}
export const regionRect = (region: SnapRegion): Rect => snapSlotRect(REGION[region][0].tree, REGION[region][1])!;

const slotsOf = (t: SnapNode): number[] => ("s" in t ? [t.s] : [...slotsOf(t.a), ...slotsOf(t.b)]);

/**
 * Lay the active mosaic out as `layout`, with tile `id` in slot `at` and the
 * others in the remaining slots in their order (extra ones share the last
 * slot). Slots left over become empty spaces offering what could fill them
 * (snap assist, see components/board/AssistTile).
 */
export function applySnapLayout(id: string, layout: SnapLayout, at: number) {
  const w = wsOf(id);
  if (!w || w !== ws.cur()) return;
  const rest = w.order().filter((x) => x !== id);
  const free = slotsOf(layout.tree).filter((s) => s !== at);
  const last = free[free.length - 1];
  const assist: Pane[] = [];
  const area = ws.areaSize();
  /** Several tiles sharing one slot: stacked along its long side (a dwindle when there are many). */
  const share = (ids: string[], dir: SplitDir): LayoutNode => {
    if (ids.length === 1) return { t: "leaf", pane: ids[0] };
    const even = ids.length <= 3;
    const [head, ...tail] = ids;
    const next: SplitDir = even ? dir : dir === "h" ? "v" : "h";
    return { t: "split", id: uid("s_"), dir, ratio: even ? 1 / ids.length : 0.5, a: { t: "leaf", pane: head }, b: share(tail, next) };
  };
  const fill = (s: number): LayoutNode | null => {
    if (s === at) return { t: "leaf", pane: id };
    if (!rest.length) {
      const p = freshPane({ type: "draft", kind: "assist" });
      assist.push(p);
      return { t: "leaf", pane: p.id };
    }
    // The last free slot takes everything that's left.
    if (s === last && rest.length > 1) {
      const r = snapSlotRect(layout.tree, s)!;
      return share(rest.splice(0), r.h * area.h > r.w * area.w ? "v" : "h");
    }
    return { t: "leaf", pane: rest.shift()! };
  };
  const build = (t: SnapNode): LayoutNode | null => {
    if ("s" in t) return fill(t.s);
    const a = build(t.a);
    const b = build(t.b);
    if (!a) return b;
    if (!b) return a;
    return { t: "split", id: uid("s_"), dir: t.dir, ratio: t.ratio, a, b };
  };
  batch(() => {
    const root = build(layout.tree);
    for (const p of assist) ws.setPanes(p.id, p);
    w.setRoot(root);
    w.setLayout("dwindle");
    w.setMaximized(null);
    w.setFocused(id);
    remoteMeta[ws.active()].layout = undefined;
  });
  commit();
}

/** Drag a tile to a side or corner of the mosaic: it snaps there, the others make room. */
export function snapToRegion(id: string, region: SnapRegion) {
  const [layout, at] = REGION[region];
  applySnapLayout(id, layout, at);
}

/** Empty spaces left by a snap that nothing filled: they close (the tiles around grow back). */
export function closeAssists(index = ws.active()) {
  for (const id of ws.list[index]?.order() ?? []) {
    const c = ws.panes[id]?.content;
    if (c?.type === "draft" && c.kind === "assist") closePane(id, false);
  }
}

export function toggleMaximize(id: string | null = workspace.focused()) {
  if (!id) return;
  const w = wsOf(id);
  if (!w) return;
  batch(() => {
    w.setMaximized((m) => (m === id ? null : id));
    w.setFocused(id);
  });
  commit();
}

/** Geometric neighbour of `id` in the current layout. */
export function neighbor(id: string, dir: Direction): string | null {
  const rects = ws.geometry().panes;
  const cur = rects.get(id);
  if (!cur) return null;
  const eps = 1e-6;
  let best: string | null = null;
  let bestScore = Infinity;
  for (const [pid, r] of rects) {
    if (pid === id) continue;
    let dist: number;
    let overlap: number;
    if (dir === "left" || dir === "right") {
      dist = dir === "right" ? r.x - (cur.x + cur.w) : cur.x - (r.x + r.w);
      overlap = Math.min(cur.y + cur.h, r.y + r.h) - Math.max(cur.y, r.y);
    } else {
      dist = dir === "down" ? r.y - (cur.y + cur.h) : cur.y - (r.y + r.h);
      overlap = Math.min(cur.x + cur.w, r.x + r.w) - Math.max(cur.x, r.x);
    }
    if (dist < -eps || overlap <= eps) continue;
    const score = dist * 10 - overlap;
    if (score < bestScore) {
      bestScore = score;
      best = pid;
    }
  }
  return best;
}

/** Neighbour in order (carousel, monocle), or geometric (tiled). */
function stepTarget(dir: Direction): string | null {
  const cur = workspace.focused();
  if (!cur) return null;
  const order = workspace.order();
  if (ws.mode() !== "tile" || workspace.layoutKind() === "monocle" || workspace.maximized()) {
    const i = order.indexOf(cur);
    const j = dir === "left" || dir === "up" ? i - 1 : i + 1;
    if (ws.mode() === "tile" && (workspace.layoutKind() === "monocle" || workspace.maximized())) return order[(j + order.length) % order.length] ?? null;
    return order[j] ?? null;
  }
  return neighbor(cur, dir);
}

export function moveFocus(dir: Direction) {
  const n = stepTarget(dir);
  if (n) focusBeside(n);
}

export function swapWith(dir: Direction) {
  const cur = workspace.focused();
  const other = stepTarget(dir);
  if (cur && other) swapPanes(cur, other);
}

const replacements = new WeakMap<Pane, number>();
const [replacementTick, bumpReplacement] = createSignal(0);
export const paneReplacement = (pane: Pane) => { replacementTick(); return replacements.get(pane) ?? 0; };
export function setPaneContent(id: string, content: PaneContent) {
  const pane = ws.panes[id];
  if (!pane) return;
  replacements.set(pane, paneReplacement(pane) + 1);
  // Replaced, not merged: what a tile showed before leaves nothing behind.
  batch(() => { ws.setPanes(id, "content", reconcile(content)); bumpReplacement(n => n + 1); });
  commit();
}

export function updateChatDraft(id: string, patch: Partial<NewChatDraft>) {
  const p = ws.panes[id];
  if (!p || p.content.type !== "chat") return;
  ws.setPanes(
    id,
    "content",
    produce((c) => {
      if (c.type === "chat") c.draft = { ...(c.draft ?? {}), ...patch };
    }),
  );
  commit();
}

/** Which tile (if any, preferring the active workspace) shows this session. */
export function paneShowing(sessionId: string): string | null {
  let other: string | null = null;
  for (const p of Object.values(ws.panes)) {
    if (sessionOf(p) !== sessionId) continue;
    if (ws.owner().get(p.id) === ws.active()) return p.id;
    other ??= p.id;
  }
  return other;
}

/** The tiles that can be seen now, as components/Workspace.tsx has them: not one behind another or beside a phone's page. */
export const [seenPanes, setSeenPanes] = createSignal("");
export const inSight = (id: string | null) => !!id && seenPanes().split(" ").includes(id);
/** The same once every movement has ended (lib/trail.ts asks what a step took off the screen). */
export const [shownPanes, setShownPanes] = createSignal("");
/** Under way: a change that is no step for Back (another device's, a new chat that becomes its chat, a move sideways). */
export let quiet = false;
export function quietly(change: () => void) {
  quiet = true;
  try {
    change();
  } finally {
    quiet = false;
  }
}
/** To an open tile beside this one, by its mark, its tab or a key: like a swipe, that is no step for Back. */
export const focusBeside = (id: string) => quietly(() => focusPane(id));
/** The chats on the screen now. */
export const chatsOnScreen = () => seenPanes().split(" ").map((id) => sessionOf(ws.panes[id]));
export const onScreen = (sessionId: string): boolean => chatsOnScreen().includes(sessionId);

/** A tile nobody has used yet: a new chat with nothing typed, and no first message on its way. */
export function isUnusedPane(id: string | null): boolean {
  const pane = id ? ws.panes[id] : undefined, c = pane?.content;
  return !!c && c.type === 'chat' && !c.sessionId && !getDraft(id!) && !memoryDrafts().some(d => d.identity === draftIdentity(id!) && (d.attachments.length || d.preparing))
    && !Object.values(state.starting).some(({ start }) => start.paneId === id && start.revision === paneReplacement(pane!));
}

/** Where something is opened. With nothing said it gets a tile of its own (`openPane`), or that of a new chat nobody has used. */
export interface OpenOpts {
  /** (What is done anyway.) */
  newPane?: boolean;
  /** Side by side with the others, however small they get: the person asked for that. */
  beside?: boolean;
  /** In the tile that is looked at: the person asked for that. What stood there comes back with "Reopen closed tile". */
  here?: boolean;
  /** Replace this tile's content. */
  pane?: string;
  /** Split `pane` (or the focused tile) on this side. */
  zone?: DropZone;
}

/** Pressed with Ctrl (Cmd) or the middle button. */
const apart = () => {
  const e = window.event as MouseEvent | undefined;
  return e?.type === "auxclick" || (e?.type === "click" && (e.ctrlKey || e.metaKey));
};

/** Put `content` on screen according to `opts`; returns the tile used. */
export function place(content: PaneContent, opts: OpenOpts = {}): string {
  const w = ws.cur(), target = opts.pane ?? w.focused();
  if (!target || (opts.zone && opts.zone !== "center") || !(opts.pane || opts.here || isUnusedPane(target)))
    return openPane(content, target, opts.zone, undefined, opts.beside || apart());
  if (opts.here) keeper?.(target, w, true);
  // (One change: Back knows then what stood in a tile I wasn't in.)
  batch(() => {
    setPaneContent(target, content);
    focusPane(target);
  });
  return target;
}

/** Where the person went last: a chat, by its row, a notification, a link (they are in it, lib/notificationPresence.ts),
 *  a new one or a note ("" both). The open list of chats closes with it (App.tsx). */
export const [wentTo, setWentTo] = createSignal<{ id: string }>();

/**
 * Open a session. If a tile already shows it, focus that tile (switching
 * workspace if needed); otherwise it is placed as `opts` says.
 */
export function openSession(sessionId: string, opts: OpenOpts = {}): string | null {
  setWentTo({ id: sessionId });
  const existing = paneShowing(sessionId);
  if (existing && !opts.pane && !opts.zone) {
    focusPane(existing);
    void ensureLoaded(sessionId).catch(() => {});
    return existing;
  }
  const target = place({ type: "chat", sessionId }, opts);
  void ensureLoaded(sessionId).catch(() => {});
  return target;
}

/** New chat, placed like any other. (An unused one is used.) */
export function newChat(opts: OpenOpts & { botId?: string } = {}): string {
  setWentTo({ id: "" });
  const target = opts.pane ?? workspace.focused();
  const cur = target ? ws.panes[target] : undefined;
  // Keep the pending model/permission choices when resetting an empty chat.
  const keep = cur?.content.type === "chat" && !cur.content.sessionId ? cur.content.draft : undefined;
  const draft: NewChatDraft | undefined = opts.botId ? { botId: opts.botId } : keep ? { ...keep, botId: undefined, private: undefined } : undefined;
  return place({ type: "chat", sessionId: null, draft }, opts);
}

/** Which tile (if any, preferring the active workspace) shows this whiteboard. */
/** Which tile (if any, preferring the active workspace) shows this note. */
export function paneShowingNote(noteId: string): string | null {
  let other: string | null = null;
  for (const p of Object.values(ws.panes)) {
    if (p.content.type !== "note" || p.content.noteId !== noteId) continue;
    if (ws.owner().get(p.id) === ws.active()) return p.id;
    other ??= p.id;
  }
  return other;
}

export function paneShowingBoard(boardId: string): string | null {
  let other: string | null = null;
  for (const p of Object.values(ws.panes)) {
    if (p.content.type !== "whiteboard" || p.content.boardId !== boardId) continue;
    if (ws.owner().get(p.id) === ws.active()) return p.id;
    other ??= p.id;
  }
  return other;
}

/**
 * Show a whiteboard: focus its tile, or open one beside its chat (or the
 * focused tile) when it was closed.
 */
export function openBoard(boardId: string, opts: OpenOpts = {}): string | null {
  const existing = paneShowingBoard(boardId);
  if (existing && !opts.pane && !opts.zone) {
    focusPane(existing);
    return existing;
  }
  const b = state.boards[boardId];
  const chat = b ? paneShowing(b.session_id) : null;
  const content: PaneContent = { type: "whiteboard", boardId };
  if (!opts.pane && !opts.zone) return openBeside(content, chat);
  return place(content, opts);
}

/** A tile of its own, beside the one it belongs to (its chat, the chat it was branched from) when that is in this mosaic. */
export function openBeside(content: PaneContent, pane: string | null): string {
  if (!pane || isUnusedPane(pane) || ws.owner().get(pane) !== ws.active()) return place(content);
  return openPane(content, pane, "beside");
}

/** Chat with a bot: to the chat of it that waits for the person, else on with its latest one, or start one. */
export function openBot(botId: string, opts: OpenOpts & { fresh?: boolean } = {}): string | null {
  if (!opts.fresh) {
    const latest = allNeeds().find((i) => i.bot_id === botId) ?? Object.values(state.sessions)
      .map((s) => s.info)
      .filter((i) => i.bot_id === botId && i.kind === "chat" && !i.archived)
      .sort((a, b) => b.updated_at - a.updated_at)[0];
    if (latest) return openSession(latest.id, opts);
  }
  return newChat({ ...opts, botId });
}

/** Split a tile (default: focused) with a new chat on the given side. */
export function splitPane(zone: "right" | "bottom", id: string | null = workspace.focused()) {
  if (ws.mode() !== "tile" && id) return openPane(undefined, id);
  return openPane({ type: "chat", sessionId: null }, id, id ? zone : undefined);
}

// ── status per workspace (for the strip) ─────────────────────────────────

/** What a tile's chat is doing (lib/chatState.ts). A whiteboard may ask, too. */
export function paneState(id: string): ChatState | undefined {
  const c = ws.panes[id]?.content;
  if (c?.type !== "whiteboard") return chatState(sessionOf(ws.panes[id]));
  return state.boards[c.boardId]?.ask ? { kind: "needs", words: "Waiting for your answer" } : undefined;
}

/** The first thing to know of several chats: what needs the person, what stopped, what came out, what goes on. */
export const firstState = (all: (ChatState | undefined)[]): ChatState | undefined =>
  (["needs", "stopped", "done", "working", "waiting"] as const).map((kind) => all.find((s) => s?.kind === kind)).find(Boolean);
/** …of a mosaic's chats, for its tab and its card. What came out in a tile on the screen, or waits there on a card in view, that tile says itself. */
export const mosaicState = (i: number) => {
  const seen = seenPanes().split(" ");
  return firstState(workspace.orderOf(i).map((id) => { const s = paneState(id); return seen.includes(id) && (s?.kind === "done" || (s?.kind === "needs" && saidHere(id, "needs"))) ? undefined : s; }));
};

// ── drafts (per pane, persisted) ─────────────────────────────────────────

const DRAFTS_KEY = "tessera.drafts.v2";
type DraftText = { paneId: string; text: string; private: boolean; title?: string };
const [drafts, setDrafts] = createStore<Record<string, DraftText>>(lsGet(DRAFTS_KEY, {}));
const legacyDrafts = lsGet<Record<string, string>>("tessera.drafts", {});
/** A draft belongs to what the pane showed when it was typed, on this server. */
export const draftIdentity = (paneId: string) => {
  const c = ws.panes[paneId]?.content;
  return JSON.stringify([ws.serverKey(), paneId, c?.type === "chat" ? c.sessionId : c?.type, ...(c?.type === "chat" && !c.sessionId && c.draft?.private ? [true] : [])]);
};
const privateDrafts = new Set<string>();
const draftListeners = new Set<() => void>();
export function onDraftChanged(cb: () => void) { draftListeners.add(cb); return () => draftListeners.delete(cb); }
let draftsChanged = false;
const storedDrafts = () => Object.fromEntries(Object.entries(drafts).filter(([, d]) => d.text && !d.private));
const saveDrafts = debounce(() => {
  draftsChanged = false;
  lsSet(DRAFTS_KEY, storedDrafts());
}, 400);
window.addEventListener("beforeunload", () => draftsChanged && saveDrafts.flush());

/** Chunk-update reload must not depend on beforeunload/debounced storage writes. */
export function persistDraftsForReload() {
  const warning = reloadWarning();
  if (warning) throw new Error(warning);
  writeDrafts("Draft save failed. Copy them before reload.");
  persist.flush(true); // Workspace/pane identity is needed to restore the saved drafts.
}

function writeDrafts(message: string) {
  const text = JSON.stringify(storedDrafts());
  localStorage.setItem(DRAFTS_KEY, text);
  if (localStorage.getItem(DRAFTS_KEY) !== text) throw new Error(message);
  saveDrafts.cancel();
  draftsChanged = false;
}
// Rekeys carry the token; removing an entry invalidates its pending preparation.
export type ComposerMemory = { attachments: Attachment[]; preparing: number; token: number };
let attachmentToken = 0;
const [attachmentDrafts, setAttachmentDrafts] = createStore<Record<string, ComposerMemory>>({});
export const composerAttachments = (identity: string) => attachmentDrafts[identity]?.attachments ?? [];
export const attachmentsPreparing = (identity: string) => !!attachmentDrafts[identity]?.preparing || composerAttachments(identity).some((a) => a.told);
let signIn = 0;
/** What was begun under one sign-in ends with it. */
export const signInGeneration = () => signIn;
export const retireSignIn = () => { signIn++; };

/** Bind a local file to the server and sign-in that asked for it. */
export function fileDestination() {
  const server = workspaceServer(), login = signIn;
  return () => {
    if (server !== workspaceServer() || server !== state.conn.serverId || login !== signIn) throw new Error("The server changed. Choose the file again.");
  };
}
export function setComposerAttachments(identity: string, next: Attachment[] | ((list: Attachment[]) => Attachment[])) {
  const pane = JSON.parse(identity)[1];
  if (draftIdentity(pane) === identity && isPrivatePane(pane)) privateDrafts.add(identity);
  if (!attachmentDrafts[identity]) setAttachmentDrafts(identity, { attachments: [], preparing: 0, token: ++attachmentToken });
  setAttachmentDrafts(identity, 'attachments', typeof next === 'function' ? next(composerAttachments(identity)) : next);
}
export function prepareAttachments(identity: string) {
  setComposerAttachments(identity, composerAttachments(identity));
  const memory = attachmentDrafts[identity], token = memory.token;
  setAttachmentDrafts(identity, 'preparing', memory.preparing + 1);
  let finished = false;
  const current = () => !finished ? Object.keys(attachmentDrafts).find(key => attachmentDrafts[key].token === token) : undefined;
  return {
    count: () => composerAttachments(current() ?? identity).length,
    append: (attachment: Attachment) => { const key = current(); if (key) setComposerAttachments(key, list => [...list, attachment]); },
    finish: () => { const key = current(); if (key) setAttachmentDrafts(key, 'preparing', n => n - 1); finished = true; },
  };
}
const memoryDrafts = () => [
  ...Object.entries(staged).map(([identity, attachments]) => ({ identity, attachments, preparing: 0 })),
  ...Object.entries(attachmentDrafts).map(([identity, memory]) => ({ identity, ...memory })),
];
const blockingDrafts = () => memoryDrafts().filter(d => d.attachments.length || d.preparing);
/** Explicit backup of blocking composers only, never unrelated retained/private drafts. */
export function draftBackup(storageFailed = false, pickedPrivate: string[] = []) {
  const blocking = blockingDrafts();
  const ordinary = blocking.length ? blocking : storageFailed ? Object.keys(drafts).map(identity => ({ identity, attachments: composerAttachments(identity), preparing: 0 })) : [];
  const selected = [...ordinary.filter(d => !privateReloadDrafts().some(p => p.identity === d.identity)), ...pickedPrivate.flatMap(identity => {
    if (!privateReloadDrafts().some(p => p.identity === identity)) return [];
    return memoryDrafts().filter(d => d.identity === identity).length ? memoryDrafts().filter(d => d.identity === identity) : [{ identity, attachments: [], preparing: 0 }];
  })];
  return JSON.stringify({ drafts: [...new Set(selected.map(d => d.identity))].flatMap(id => drafts[id] ? [{ ...drafts[id], identity: id }] : []), attachments: selected.flatMap(d => d.attachments) }, null, 2);
}
export function privateReloadDrafts() {
  const identities = new Set([...Object.entries(drafts).filter(([, d]) => d.private && d.text).map(([id]) => id), ...blockingDrafts().filter(d => privateDrafts.has(d.identity) || drafts[d.identity]?.private).map(d => d.identity)]);
  return [...identities].map(identity => {
    const [server, pane, chat] = JSON.parse(identity);
    return { identity, title: drafts[identity]?.title || (server === ws.serverKey() && chat ? state.sessions[chat]?.info.title : '') || 'New private chat', canOpen: server === ws.serverKey(), pane, chat };
  });
}
export function openPrivateDraft(identity: string) {
  const item = privateReloadDrafts().find(d => d.identity === identity);
  if (!item?.canOpen) return;
  if (ws.panes[item.pane] && draftIdentity(item.pane) === identity) {
    if (!item.chat && !isPrivatePane(item.pane)) setPaneContent(item.pane, { type: 'chat', sessionId: null, draft: { private: true } });
    focusPane(item.pane); focusComposer(item.pane); return;
  }
  const occupied = ws.panes[item.pane] && (ws.panes[item.pane].content.type !== 'chat' || getDraft(item.pane) || memoryDrafts().some(d => d.identity === draftIdentity(item.pane) && (d.attachments.length || d.preparing)));
  if (occupied) { toast({ level: 'warning', message: 'This draft’s pane has another unsent draft. Send or discard that draft first. Nothing was moved.' }); return; }
  const content: PaneContent = { type: 'chat', sessionId: item.chat, draft: item.chat ? undefined : { private: true } };
  if (ws.panes[item.pane]) { setPaneContent(item.pane, content); focusPane(item.pane); }
  else openPane(content, workspace.focused(), undefined, item.pane);
  focusComposer(item.pane);
}
export function discardPrivateDraft(identity: string) {
  forgetDrafts([identity]);
  for (const callback of draftListeners) callback();
}
export function reloadWarning() {
  const blocking = blockingDrafts();
  if (blocking.some(d => d.preparing)) return 'Still preparing attachments. Wait until preparation finishes before reloading or backing up.';
  if ([...Object.values(state.sessions), ...Object.values(state.starting)].some(s => s.pending.some(p => !p.sent && !p.kept))) return 'A message that is only in memory has not been sent.';
  const priv = privateReloadDrafts();
  if (priv.length) return `Private drafts are memory-only: ${priv.map(d => d.title).join(', ')}. Open or discard each one before reloading. Select a private draft explicitly to include it in a backup.`;
  return blocking.length ? 'Unsent attachments and pastes are memory-only. Save or copy the blocking drafts before reloading.' : '';
}

/**
 * Before a message is sent its saved draft must be verifiably gone. Storage that refuses the write
 * (full, or switched off) must not block every send: then the saved copy is dropped whole (memory keeps
 * every draft and saves again when it can), and the send stops only if even that cannot be confirmed.
 */
export function flushDrafts() {
  try { return writeDrafts(""); } catch { draftsChanged = true; }
  try { localStorage.removeItem(DRAFTS_KEY); if (!localStorage.getItem(DRAFTS_KEY)) return; } catch { /* stop the send */ }
  throw new Error("Couldn't remove the saved draft.");
}
export const getDraft = (paneId: string, identity = draftIdentity(paneId)) => drafts[identity]?.text ?? "";
/** The chats with a message typed on this device and not sent. As one text: it changes when a draft comes or goes, not at every letter. */
const draftChats = createRoot(() => createMemo(() => Object.entries(drafts).filter(([, d]) => d?.text.trim()).map(([key]) => JSON.parse(key)).filter(([server]) => server === ws.serverKey()).map(([, , chat]) => chat).join(" ")));
export const hasDraft = (sessionId: string) => draftChats().includes(sessionId);
/** Words or files begun in this tile and not sent, in any chat it has shown. */
export const holdsDraft = (paneId: string) => [...Object.keys(drafts), ...blockingDrafts().map((d) => d.identity)].some((key) => JSON.parse(key)[1] === paneId);
export function setDraft(paneId: string, text: string, identity = draftIdentity(paneId), privateChat = draftIdentity(paneId) === identity && isPrivatePane(paneId)) {
  if (privateChat) privateDrafts.add(identity);
  const chat = JSON.parse(identity)[2];
  setDrafts(identity, text ? { paneId, text, private: privateDrafts.has(identity), title: typeof chat === 'string' ? state.sessions[chat]?.info.title : undefined } : undefined!);
  draftsChanged = true;
  saveDrafts();
  for (const cb of draftListeners) cb();
}
/** What is being written (words, files, files on their way) goes on under another name: another tile, or the chat just made. */
export function carryDraft(from: string, to: string) {
  batch(() => {
    if (drafts[from]) setDrafts(to, { ...drafts[from], paneId: JSON.parse(to)[1] });
    if (attachmentDrafts[from]) setAttachmentDrafts(to, attachmentDrafts[from]);
    if (staged[from]) setStaged(to, staged[from]);
    setDrafts(from, undefined!);
    setAttachmentDrafts(from, undefined!);
    setStaged(from, undefined!);
    // (Words of a message that is being changed are still that message's.)
    if (editing(from)) setEditing(to, editing(from)), setEditing(from);
  });
  if (privateDrafts.delete(from)) privateDrafts.add(to);
  draftsChanged = true;
  saveDrafts();
}
/** What is being written in this tile (without one: in any there is or was), for each chat it showed. */
export const draftsOf = (paneId?: string) => [...new Set([drafts, attachmentDrafts, staged].flatMap(Object.keys))].filter((key) => {
  const [server, pane] = JSON.parse(key);
  return server === ws.serverKey() && (!paneId || pane === paneId);
});
const holds = (key: string) => !!drafts[key]?.text || !!staged[key]?.length || !!attachmentDrafts[key]?.preparing || !!composerAttachments(key).length;
/** What goes with this tile when it closes: what is begun in a new chat it shows, or in a private one. (The rest stays, see below.) */
export const tileDrafts = (paneId: string) => draftsOf(paneId).filter((key) => privateDrafts.has(key) || (key === draftIdentity(paneId) && !JSON.parse(key)[2]));
function forgetDrafts(keys: string[]) {
  batch(() => {
    for (const key of keys) {
      setDrafts(key, undefined!);
      setStaged(key, undefined!);
      setAttachmentDrafts(key, undefined!);
      privateDrafts.delete(key);
    }
  });
  draftsChanged = true;
  saveDrafts();
}
function moveDrafts(from: string, to: string) {
  for (const key of draftsOf(from)) {
    const [server, , ...chat] = JSON.parse(key);
    carryDraft(key, JSON.stringify([server, to, ...chat]));
  }
  // So does a new chat that waits to be made.
  for (const s of Object.values(state.starting)) if (s.start.paneId === from) setState("starting", s.info.id, "start", { paneId: to, revision: paneReplacement(ws.panes[to]) });
}
/** Signed out of a server, or no longer paired with it: neither its tiles nor what is half written there stay on this device. */
export function forgetWorkspace(server: string) {
  batch(() => {
    for (const set of [setDrafts, setAttachmentDrafts, setStaged] as SetStoreFunction<Record<string, unknown>>[]) set(produce((all) => {
      for (const key of Object.keys(all)) if (JSON.parse(key)[0] === server) delete all[key];
    }));
    if (ws.serverKey() === server) ws.setServerKey(null);
  });
  forgetEditing(server);
  try { flushDrafts(); } catch { /* storage that is switched off holds none */ }
  persist.cancel();
  lsSet(storageKey(server), undefined);
}
// Attachments handed to a tile's composer (a rewound message's images come
// back with its text). Memory only; whichever composer the tile shows takes them.
const [staged, setStaged] = createStore<Record<string, Attachment[]>>({});
export const stagedAttachments = (paneId: string, identity = draftIdentity(paneId)): readonly Attachment[] => staged[identity] ?? [];
export function stageAttachments(paneId: string, atts: Attachment[], identity = draftIdentity(paneId), privateChat = isPrivatePane(paneId)) {
  if (privateChat) privateDrafts.add(identity);
  if (atts.length) setStaged(identity, [...(staged[identity] ?? []), ...atts]);
}
/** Take (and forget) what was staged for this exact composer identity. */
export function takeStagedAttachments(paneId: string): Attachment[] {
  const identity = draftIdentity(paneId);
  const list = (staged[identity] ?? []).map((a) => ({ ...a }));
  if (list.length) setStaged(identity, undefined!);
  return list;
}

// Words are the chat's they were written for, whatever tile they stand in: when that is closed or shows something else, the
// next one that shows the chat has them in its box, unless others are begun there. So has the next new chat what was begun
// in one. (Not a private chat's.)
createRoot(() => createComputed(() => {
  const shown = Object.values(ws.panes).flatMap((p) => (p.content.type === "chat" ? [[p.id, p.content.sessionId] as const] : []));
  untrack(() => {
    const boxes = shown.filter(([id]) => !isPrivatePane(id)).map(([id, chat]) => ({ box: draftIdentity(id), chat }));
    for (const key of draftsOf().filter((k) => holds(k) && !privateDrafts.has(k))) {
      const its = boxes.filter((b) => b.chat === JSON.parse(key)[2]);
      const next = its.some((b) => b.box === key) ? undefined : its.find((b) => !holds(b.box));
      if (next) carryDraft(key, next.box);
    }
  });
}));

/** A tile showing a private chat (or a new private chat not sent yet). */
export function isPrivatePane(paneId: string): boolean {
  const c = ws.panes[paneId]?.content;
  if (c?.type !== 'chat') return false;
  return !!c.draft?.private || (!!c.sessionId && (privateIds.has(c.sessionId) || !!state.sessions[c.sessionId]?.info.private));
}

/** The session shown in a pane, if any. */
export function paneSession(paneId: string) {
  const sid = sessionOf(ws.panes[paneId]);
  return sid ? state.sessions[sid] : undefined;
}

// ── where the keyboard goes in a tile ────────────────────────────────────

const composerFocus = new Map<string, () => void>();
const composerInsert = new Map<string, (text: string) => void>();
// A tile created a moment ago may not have drawn its message box yet: it gets the
// keyboard as soon as it registers, instead of leaving it in the old tile.
let pendingFocus: string | null = null;
/** The tile whose message box had the keyboard and is being replaced by another one: an empty chat has its own. */
let handedOn: string | null = null;
/** After layout, unless it went elsewhere since `at` had it. */
const focusNext = (paneId: string, at: Element | null) => requestAnimationFrame(() => {
  if (workspace.focused() === paneId && document.activeElement === at) composerFocus.get(paneId)?.();
});
/** What of a tile takes the keyboard: its message box, a note's text, a file. `insert`: one that takes what is typed over the tile, too.
 *  `focused`: whether it has the keyboard now, for the one that takes its place. */
export function registerComposer(paneId: string, focus: () => void, insert?: (text: string) => void, focused?: () => boolean) {
  composerFocus.set(paneId, focus);
  if (insert) composerInsert.set(paneId, insert);
  if (pendingFocus === paneId || handedOn === paneId) {
    pendingFocus = handedOn = null;
    focusNext(paneId, document.body);
  }
  return () => {
    if (focused?.()) {
      handedOn = paneId;
      queueMicrotask(() => { handedOn = null; });
    }
    // Only unregister ourselves: a replacement composer may already be mounted.
    if (composerFocus.get(paneId) === focus) composerFocus.delete(paneId);
    if (insert && composerInsert.get(paneId) === insert) composerInsert.delete(paneId);
  };
}

/** The tile has a message box to type into. */
export const hasComposer = (paneId: string) => composerInsert.has(paneId);

/** Put text into a tile's message box where its caret is, and focus it (typing over a tile). */
export function typeIntoComposer(paneId: string, text: string): boolean {
  const insert = composerInsert.get(paneId);
  if (!insert) return false;
  pendingFocus = null;
  insert(text);
  return true;
}
/** The keyboard leaves what it is in: what is typed next must not land in the tile that was left. */
export function dropFocus() {
  pendingFocus = null;
  (document.activeElement as HTMLElement | null)?.blur?.();
}
export function focusComposer(paneId: string | null = workspace.focused(), once = false) {
  if (!paneId) return;
  const focus = composerFocus.get(paneId);
  if (once) return void (focus ? focus() : focusNext(paneId, document.body));
  if (!focus) {
    dropFocus();
    pendingFocus = paneId;
    return;
  }
  pendingFocus = null;
  // Now, so the very next keystroke lands here, and again after layout
  // in case the tile was still animating in.
  focus();
  focusNext(paneId, document.activeElement);
}
