// Which boards the chat's `whiteboard` calls and `visual` blocks show, and where each is
// drawn (lib/visualPlaces.ts has the rules). Loads with the first visual.
import { createMemo, createRoot, type Accessor } from "solid-js";
import { unwrap } from "solid-js/store";
import type { Tokens } from "marked";
import type { Whiteboard } from "../proto/Whiteboard";
import type { AssistantPart } from "../proto/AssistantPart";
import { isBoardTool } from "./boards";
import { lexBlocks } from "./markdown";
import { boardId, hasVisualFence, isVisualFence } from "./mdstream";
import { isProtocolEntry } from "./completion";
import { ensureBoardContent, isBusy, state, type SessionState, type ToolResultEntry } from "./store";
import { argsObject } from "./tools";
import { startsTurn } from "./transcript";
import { blockKey, placeVisuals, type Mention, type Placed } from "./visualPlaces";

const asksForTile = (a: Record<string, unknown>) => a.open === true || a.tile === true || a.show === true;
const shows = (a: Record<string, unknown> | undefined) => (a?.action ?? "show") === "show";
const drawable = (b: Whiteboard | undefined) => (b && !b.by_user && /^(html|markdown|image)$/.test(b.content.type) ? b : null);

/**
 * The visual a call shows: from its result, or while it still runs from the board itself,
 * which names the call that showed it. An older result may lack the marks; resolve it only
 * to a visual owned by this chat.
 */
export function boardForVisual(s: SessionState, callId: string, args: unknown, result?: ToolResultEntry) {
  if (!result) {
    if (!isBusy(s.info)) return null;
    return drawable(Object.values(state.boards).find((b) => b.shown_by === callId && b.session_id === s.info.id));
  }
  if (result.is_error) return null;
  const mark = (result.details as { board?: { inline?: unknown } } | undefined)?.board?.inline;
  if (mark === false) return null;
  const a = argsObject(args);
  if (mark !== true && (!a || !shows(a) || asksForTile(a))) return null;
  const ref = boardOfCall(s.info.id, args, result.details);
  const b = drawable(ref ? state.boards[ref.id] : undefined);
  // A copy of a chat (a branch) has the original's records: the server's own mark is enough there.
  return b && (mark === true || b.session_id === s.info.id) ? b : null;
}

/** The board a block in this chat's answer may name: this chat's, its helpers', or one a call here showed. */
export function boardForBlock(s: SessionState, id: string): Whiteboard | undefined {
  const b = drawable(state.boards[id]);
  if (!b) return;
  const sid = s.info.id;
  return b.session_id === sid || state.sessions[b.session_id]?.info.parent_id === sid || placesOf(s)().shown.has(id) ? b : undefined;
}

/** A `show` still being written that will likely be drawn in the chat (not asked for a tile, not a web page). */
export function drawsInline(args: unknown): boolean {
  const a = argsObject(args);
  // Still streaming: what has arrived so far.
  if (!a && typeof args === "string")
    return /"(html|markdown|image_path)"\s*:/.test(args) && !/"(open|tile|show)"\s*:\s*true/.test(args) && !/"action"\s*:\s*"(?!show")/.test(args);
  if (!a || !shows(a)) return false;
  return !asksForTile(a) && (a.html !== undefined || a.markdown !== undefined || a.image_path !== undefined);
}

/** Since call `id` the agent has only shown more: the message that may place them all is still to come. */
export function stillShowing(s: SessionState, id: string): boolean {
  const showing = new Set<string>();
  for (let at = s.entries.length - 1; at >= 0; at--) {
    const e = s.entries[at];
    if (e.kind === "tool_result") continue;
    if (e.kind !== "assistant") return false;
    const own = e.content.findIndex((p) => p.type === "tool_call" && p.id === id);
    for (const p of e.content.slice(own + 1)) {
      if (p.type === "text" && p.text.trim()) return false;
      if (p.type !== "tool_call") continue;
      if (!isBoardTool(p.name) || !shows(argsObject(p.arguments))) return false;
      showing.add(p.id);
    }
    if (own >= 0) return Object.keys(s.running).every((call) => showing.has(call));
  }
  return false;
}

function blocks(text: string, final: boolean) {
  if (!hasVisualFence(text)) return [];
  // The lexer can put the closing line break in a separate space token.
  return lexBlocks(text.replace(/\r\n?/g, "\n"))
    .filter((t, i, tokens) => isVisualFence(t, final || i < tokens.length - 1))
    .map((t) => boardId((t as Tokens.Code).text));
}
const said = new WeakMap<AssistantPart, ReturnType<typeof blocks>>();

export interface Places {
  /** By call id, or `blockKey` of a message's row (lib/transcript.ts keys; `live:n` while it is written). */
  get: (key: string) => Placed | undefined;
  shown: ReadonlySet<string>;
}
const cache = new WeakMap<SessionState, Accessor<Places>>();

/** Every place of this chat, from its records: which rows are on the page makes no difference. */
export function placesOf(s: SessionState): Accessor<Places> {
  let memo = cache.get(s);
  if (!memo) {
    memo = createRoot(() => {
      const history = createMemo(() => {
        // New entries (a later call) and rewritten ones; the scan itself reads them untracked.
        void s.entries.length;
        void s.entriesVersion;
        const mentions: Mention[] = [];
        let turn = 0, message = 0;
        const entries = unwrap(s.entries);
        entries.forEach((e, at) => {
          if (startsTurn(e)) turn++;
          if (e.kind !== "assistant" || isProtocolEntry(e, entries[at - 1])) return;
          message++;
          e.content.forEach((p, i) => {
            if (p.type === "text") {
              let ids = said.get(p);
              if (!ids) said.set(p, (ids = blocks(p.text, true)));
              ids.forEach((id, n) => id && mentions.push({ key: blockKey(`t:${e.seq}@${e.ts}:${i}`, n), board: id, turn, message, block: true }));
            } else if (p.type === "tool_call" && isBoardTool(p.name) && shows(argsObject(p.arguments))) {
              const r = s.results[p.id];
              // A call without a result: only one that runs now can have shown anything.
              if (!r && entries.slice(at + 1).some((x) => x.kind === "assistant")) return;
              const b = boardForVisual(s, p.id, p.arguments, r);
              const version = r ? (r.details as { board?: { version?: unknown } } | undefined)?.board?.version : b?.version;
              if (b) mentions.push({ key: p.id, board: b.id, turn, message, version: typeof version === "number" ? version : undefined });
            }
          });
        });
        return { mentions, turn, message, last: entries.at(-1) };
      });
      // The blocks of the message being written: looked at with every word, told on only when one comes or goes.
      const writing = createMemo(() => {
        const { turn, message, last } = history();
        const st = s.streaming;
        const live: Mention[] = [], same = new Map<string, string>();
        if (st && st.author !== "harness:completion") st.content.forEach((p, i) => {
          if (p?.type !== "text") return;
          const now = blocks(p.text, st.ended);
          // For a moment the message can be both: written to the history and still in the stream.
          const kept = last?.kind === "assistant" && last.content[i];
          const stored = now.length && kept && kept.type === "text" && kept.text === p.text;
          now.forEach((id, n) => {
            const key = blockKey(`live:${i}`, n);
            if (stored) same.set(key, blockKey(`t:${last.seq}@${last.ts}:${i}`, n));
            else if (id) live.push({ key, board: id, turn, message: message + 1, block: true });
          });
        });
        return { live, same, sign: [...live.map((m) => `${m.key}=${m.board}`), ...same].join() + `@${turn}.${message}` };
      }, undefined, { equals: (a, b) => a.sign === b.sign });
      return createMemo<Places>(() => {
        const { mentions } = history(), { live, same } = writing();
        const at = placeVisuals(live.length ? [...mentions, ...live] : mentions);
        return { get: (key) => at.get(same.get(key) ?? key), shown: new Set(mentions.filter((m) => !m.block).map((m) => m.board)) };
      });
    });
    cache.set(s, memo);
  }
  return memo;
}

/**
 * A board's body is wanted on screen (an inline visual came near the
 * viewport). Large bodies stay off the live stream (`content_ref`): fetch
 * this one now, once; offscreen visuals never ask.
 */
export function needBoardContent(id: string): void {
  void ensureBoardContent(id).catch(() => {});
}

/** The board a `whiteboard` tool call showed: from its result, its arguments, or the chat's boards by title. */
export function boardOfCall(sessionId: string, args: unknown, details: unknown): { id: string; title?: string; kind?: string } | null {
  const d = details as { board?: { id?: unknown; title?: unknown; kind?: unknown }; board_id?: unknown; id?: unknown } | undefined;
  const fromDetails = d?.board && typeof d.board.id === "string" ? d.board : typeof d?.board_id === "string" ? { id: d.board_id } : null;
  if (fromDetails && typeof fromDetails.id === "string")
    return { id: fromDetails.id, title: typeof (fromDetails as { title?: unknown }).title === "string" ? (fromDetails as { title: string }).title : undefined, kind: typeof (fromDetails as { kind?: unknown }).kind === "string" ? (fromDetails as { kind: string }).kind : undefined };
  const a = (typeof args === "string" ? safeJson(args) : args) as { id?: unknown; title?: unknown } | undefined;
  if (a && typeof a.id === "string") return { id: a.id };
  if (a && typeof a.title === "string") {
    const hit = Object.values(state.boards).find((b) => b.session_id === sessionId && b.title === a.title);
    if (hit) return { id: hit.id, title: hit.title };
  }
  return null;
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}
