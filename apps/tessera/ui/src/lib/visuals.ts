// Visuals drawn right in the chat (an agent's `whiteboard show` of HTML,
// notes or a picture): which `whiteboard` calls draw one. This part is on the
// chat's first load; the visual itself, its sandboxed frame and the one
// message it may send (lib/visualFrame.ts) load with the first visual.
import { createContext, createMemo, createRoot, type Accessor } from "solid-js";
import type { Whiteboard } from "../proto/Whiteboard";
import { unwrap } from "solid-js/store";
import { ensureBoardContent, state, type SessionState, type ToolResultEntry } from "./store";
import { boardOfCall, isBoardTool } from "./boards";
import { argsObject } from "./tools";

// ── which call shows a board ────────────────────────────────────────────

const latest = new WeakMap<SessionState, Accessor<Map<string, string>>>();

/**
 * Per board, the latest `whiteboard` call in this chat that drew it in the
 * chat. Only that one draws it; earlier ones point down to it (a board has
 * one current version, so drawing it twice would only repeat it).
 */
export function latestInlineCall(s: SessionState, boardId: string): string | undefined {
  return inlineCalls(s)().get(boardId);
}

export function inlineCalls(s: SessionState) {
  let memo = latest.get(s);
  if (!memo) {
    memo = createRoot(() =>
      createMemo(() => {
        // New entries (a later call) and rewritten ones; the scan itself reads them untracked.
        void s.entries.length;
        void s.entriesVersion;
        const out = new Map<string, string>();
        for (const e of unwrap(s.entries)) {
          if (e.kind !== "assistant") continue;
          for (const p of e.content) {
            if (p.type !== "tool_call" || !isBoardTool(p.name)) continue;
            if ((argsObject(p.arguments)?.action ?? "show") !== "show") continue;
            const b = boardForVisual(s.info.id, p.arguments, s.results[p.id]);
            if (b) out.set(b.id, p.id);
          }
        }
        return out;
      }),
    );
    latest.set(s, memo);
  }
  return memo;
}

export const VisualPlacement = createContext<{
  board: Placement["board"];
  anchor: (id: string) => Anchor | undefined;
}>();

type Anchor = { row: string; at: number };

export type Placement = {
  board: (id: string) => Whiteboard | undefined;
  position: (id: string, at: number) => "first" | "other" | undefined;
};

/** An older result may lack the marker; resolve it only to a visual owned by this chat. */
export function boardForVisual(sessionId: string, args: unknown, result?: ToolResultEntry) {
  if (!result || result.is_error) return null;
  const mark = (result.details as { board?: { inline?: unknown } } | undefined)?.board?.inline;
  if (mark === false) return null;
  const a = argsObject(args);
  if (mark !== true && (!a || (a.action !== undefined && a.action !== "show") || asksForTile(a))) return null;
  const ref = boardOfCall(sessionId, args, result.details);
  const b = ref && state.boards[ref.id];
  if (!b || b.session_id !== sessionId || b.by_user) return null;
  const kind = b.content.type;
  return kind === "html" || kind === "markdown" || kind === "image" ? b : null;
}

export const asksForTile = (a: Record<string, unknown>) => a.open === true || a.tile === true || a.show === true;

/** A `show` still being written that will likely be drawn in the chat (not asked for a tile, not a web page). */
export function drawsInline(args: unknown): boolean {
  const a = argsObject(args);
  // Still streaming: what has arrived so far.
  if (!a && typeof args === "string")
    return /"(html|markdown|image_path)"\s*:/.test(args) && !/"(open|tile|show)"\s*:\s*true/.test(args) && !/"action"\s*:\s*"(?!show")/.test(args);
  if (!a || (a.action !== undefined && a.action !== "show")) return false;
  return !asksForTile(a) && (a.html !== undefined || a.markdown !== undefined || a.image_path !== undefined);
}

/**
 * A board's body is wanted on screen (an inline visual came near the
 * viewport). Large bodies stay off the live stream (`content_ref`): fetch
 * this one now, once; offscreen visuals never ask.
 */
export function needBoardContent(id: string): void {
  void ensureBoardContent(id).catch(() => {});
}
