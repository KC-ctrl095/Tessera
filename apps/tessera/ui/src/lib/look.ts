// "The agent sees what you see": a picture of a visual in the chat or of a
// whiteboard tile as it is on this screen, for an agent that asked to look
// (`board_snapshot_request`) or for "Ask about this".
//
// Privacy rules, all enforced here or in the shell:
// - only on request: the server's request for one board, or the user's
//   own click (`captureTile`); never in the background or on a timer;
// - only while that board can actually be seen on this screen (the app in
//   front, its tile or chat on the current mosaic and page, nothing covering
//   it);
// - only the part of its own content area that shows: the shell copies
//   exactly that rect of the app's own web view, never the window, the app
//   around it or the desktop;
// - nothing is kept: the picture goes to the server and is dropped;
// - each device can turn it off (Settings → Privacy & safety → More,
//   lib/snapshot.ts).
import { createSignal } from "solid-js";
import type { SnapshotImage } from "../proto/SnapshotImage";
import { boardCapture } from "./boardFrames";
import { agentLooks, canCaptureHere } from "./snapshot";
import { call } from "./store";
import { workspace } from "./workspace";

// ── "The agent looked at this" ──────────────────────────────────────────

/** How long a tile shows that the agent just looked at it. */
export const LOOKED_MS = 6000;
const [looked, setLooked] = createSignal<Record<string, number>>({});
const lookTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * True for a few seconds after an agent got a picture of this board from
 * this device: the board tile shows a quiet "The agent looked at this".
 */
export const lookedAt = (boardId: string): boolean => !!looked()[boardId];

function markLooked(boardId: string) {
  setLooked((m) => ({ ...m, [boardId]: Date.now() }));
  clearTimeout(lookTimers.get(boardId));
  lookTimers.set(
    boardId,
    setTimeout(() => {
      lookTimers.delete(boardId);
      setLooked((m) => {
        const next = { ...m };
        delete next[boardId];
        return next;
      });
    }, LOOKED_MS),
  );
}

// ── finding the tile on screen ──────────────────────────────────────────

const paneEl = (paneId: string) => document.querySelector<HTMLElement>(`section.pane[data-pane-id="${CSS.escape(paneId)}"]`);

/**
 * The part of a whiteboard tile's content area that can be seen right now,
 * in CSS pixels, or why not. Not the tile's header or address bar: only what
 * the board itself shows.
 */
export function visibleTileRect(paneId: string): { rect: DOMRect } | { error: string } {
  const notShown = { error: "The whiteboard isn't on screen on this device" };
  if (document.visibilityState !== "visible") return notShown;
  const pane = workspace.panes[paneId];
  if (pane?.content.type !== "whiteboard") return notShown;
  if (workspace.paneWorkspace(paneId) !== workspace.active()) return notShown;
  const section = paneEl(paneId);
  const body = section?.querySelector<HTMLElement>(".board-body");
  if (!section || !body) return notShown;
  const b = body.getBoundingClientRect();
  const seen = seenRect(body, [section]);
  // Mostly hidden (a neighbour page peeking in) counts as not on screen.
  if (!seen || seen.width * seen.height < 0.4 * b.width * b.height) return notShown;
  return uncovered(body, seen);
}

/** What shows of `body` inside these boxes and the window (a tile mid-swipe is partly off screen). */
function seenRect(body: HTMLElement, inside: Iterable<HTMLElement>): DOMRect | null {
  const b = body.getBoundingClientRect();
  let [x0, y0, x1, y1] = [Math.max(b.left, 0), Math.max(b.top, 0), Math.min(b.right, window.innerWidth), Math.min(b.bottom, window.innerHeight)];
  for (const el of inside) {
    const s = el.getBoundingClientRect();
    [x0, y0, x1, y1] = [Math.max(x0, s.left), Math.max(y0, s.top), Math.min(x1, s.right), Math.min(y1, s.bottom)];
  }
  return x1 - x0 < 48 || y1 - y0 < 48 ? null : new DOMRect(x0, y0, x1 - x0, y1 - y0);
}

/** That part, unless something lies on top of it. */
function uncovered(body: HTMLElement, { x: x0, y: y0, width: w, height: h }: DOMRect): { rect: DOMRect } | { error: string } {
  // Nothing on top of it: a dialog, the drawer, the mosaic overview, a menu.
  const at = (fx: number, fy: number) => {
    const el = document.elementFromPoint(x0 + w * fx, y0 + h * fy);
    return !!el && body.contains(el);
  };
  const corners = [at(0.25, 0.25), at(0.75, 0.25), at(0.25, 0.75), at(0.75, 0.75)].filter(Boolean).length;
  if (!at(0.5, 0.5) || corners < 3) return { error: "Something covers the whiteboard on this device" };
  return { rect: new DOMRect(x0, y0, w, h) };
}

/**
 * The part of a visual in the chat that shows right now: of its content only,
 * cut by everything that scrolls or clips around it.
 */
export function visibleVisualRect(boardId: string): { rect: DOMRect } | { error: string } {
  let why = { error: "The whiteboard isn't on screen on this device" };
  if (document.visibilityState !== "visible") return why;
  for (const body of document.querySelectorAll<HTMLElement>(`.ivis[data-board="${CSS.escape(boardId)}"] > .ivis-body`)) {
    const around: HTMLElement[] = [];
    for (let el = body.parentElement; el && el !== document.body; el = el.parentElement) {
      const o = getComputedStyle(el);
      if (o.overflowX !== "visible" || o.overflowY !== "visible") around.push(el);
    }
    const seen = seenRect(body, around);
    const v = seen && uncovered(body, seen);
    if (!v) continue;
    if ("rect" in v) return v;
    why = v;
  }
  return why;
}

/** Every tile showing this board, on the current mosaic first. */
function panesShowing(boardId: string): string[] {
  return Object.values(workspace.panes)
    .filter((p) => p.content.type === "whiteboard" && p.content.boardId === boardId)
    .map((p) => p.id)
    .sort((a, b) => Number(workspace.paneWorkspace(b) === workspace.active()) - Number(workspace.paneWorkspace(a) === workspace.active()));
}

// ── taking the picture ──────────────────────────────────────────────────

let busy: Promise<unknown> = Promise.resolve();

/** One capture at a time: the shell reads the screen as it is now. */
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = busy.then(fn, fn);
  busy = run.catch(() => {});
  return run;
}

/** A picture of a tile's content as it is on screen now, or why there is none. */
export const tryCaptureTile = (paneId: string) => tryCapture(() => visibleTileRect(paneId));

function tryCapture(where: () => { rect: DOMRect } | { error: string }): Promise<{ image: SnapshotImage } | { error: string }> {
  return serial(async () => {
    if (!canCaptureHere) return { error: "can't capture on this device" };
    const v = where();
    if ("error" in v) return v;
    // Let the frame settle (a menu that just closed, a tile that just slid in).
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const again = where();
    if ("error" in again) return again;
    const r = again.rect;
    try {
      const image = await boardCapture({ x: r.x, y: r.y, width: r.width, height: r.height, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight });
      if (!image) return { error: "can't capture on this device" };
      return { image };
    } catch (e) {
      return { error: `Couldn't take the picture: ${String((e as Error)?.message ?? e)}` };
    }
  });
}

/** `captureTile` of lib/snapshot.ts. */
export async function captureTile(paneId: string): Promise<SnapshotImage | null> {
  const r = await tryCaptureTile(paneId);
  return "image" in r ? r.image : null;
}

// ── answering the server ────────────────────────────────────────────────

/** Requests per board, to keep a looping agent from filming the screen. */
const lastAsk = new Map<string, number>();
const MIN_GAP_MS = 1500;

export async function answer(requestId: string, boardId: string) {
  let reply: { image: SnapshotImage } | { error: string };
  const prev = lastAsk.get(boardId) ?? 0;
  if (!agentLooks()) reply = { error: "Looking at whiteboards is turned off on this device" };
  else if (!canCaptureHere) reply = { error: "can't capture on this device" };
  else if (Date.now() - prev < MIN_GAP_MS) reply = { error: "Asked again too soon; try again in a moment" };
  else {
    lastAsk.set(boardId, Date.now());
    reply = { error: "The whiteboard isn't on screen on this device" };
    for (const id of panesShowing(boardId)) {
      reply = await tryCaptureTile(id);
      if ("image" in reply) break;
    }
    if ("error" in reply) {
      const inChat = await tryCapture(() => visibleVisualRect(boardId));
      if ("image" in inChat || !panesShowing(boardId).length) reply = inChat;
    }
  }
  if ("image" in reply) markLooked(boardId);
  const params = "image" in reply ? { request_id: requestId, image: reply.image } : { request_id: requestId, error: reply.error };
  try {
    await call<null>({ method: "board_snapshot", params });
  } catch (e) {
    // An older server, or the request already timed out there.
    console.warn("board_snapshot", e);
  }
}
