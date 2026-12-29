// Who belongs to which chat: its helpers, the bots at work for it. Every turn on a chat's page asks that, its message box,
// its row in the list and its menu, so the list of all chats is gone through once for all of them, and again when one of
// it changed. Who asks hears of it only when somebody came or went.
import { createMemo, createRoot, type Accessor } from "solid-js";
import type { SessionInfo } from "../proto/SessionInfo";
import { isBusy, state } from "./store";

type Kin = Map<string, SessionInfo[]>;
const none: SessionInfo[] = [];
const same = (a: Kin, b: Kin) => a.size === b.size && [...b].every(([id, now]) => {
  const was = a.get(id);
  return was?.length === now.length && now.every((i, n) => i === was[n]);
});

let kin: Accessor<{ helpers: Kin; bots: Kin; reviews: Kin }> | undefined;
/** Everybody's, worked out with the first question. */
const all = () => (kin ??= createRoot(() => createMemo(() => {
  const helpers: Kin = new Map(), bots: Kin = new Map(), reviews: Kin = new Map();
  const add = (to: Kin, id: string, i: SessionInfo) => {
    const mine = to.get(id);
    if (mine) mine.push(i);
    else to.set(id, [i]);
  };
  for (const { info: i } of Object.values(state.sessions)) {
    if (i.working_for && !i.archived && isBusy(i)) add(bots, i.working_for.session_id, i);
    if (!i.parent_id) continue;
    if (i.internal) {
      if (isBusy(i)) add(reviews, i.parent_id, i);
    } else if (i.kind === "subagent") add(helpers, i.parent_id, i);
  }
  for (const mine of helpers.values()) mine.sort((a, b) => a.created_at - b.created_at);
  for (const mine of bots.values()) mine.sort((a, b) => (a.working_for?.since ?? 0) - (b.working_for?.since ?? 0));
  return { helpers, bots, reviews };
}, undefined, { equals: (a, b) => same(a.helpers, b.helpers) && same(a.bots, b.bots) && same(a.reviews, b.reviews) })))();

/**
 * Subagent sessions of `parent` (they reach us through `session_updated`).
 * The harness's own helpers (the memory review) are not subagents the user
 * started: they are never listed.
 */
export const childSessions = (parentId: string): readonly SessionInfo[] => all().helpers.get(parentId) ?? none;

/** Bots working on something this chat handed them in the background (`message_bot`; `working_for`). */
export const botsWorkingFor = (parentId: string): readonly SessionInfo[] => all().bots.get(parentId) ?? none;

/** The harness is reviewing this chat for memory right now (an internal helper is at work). */
export const reviewingMemory = (parentId: string): boolean => all().reviews.has(parentId);
