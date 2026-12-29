// Going to what a chat's state speaks of, first of all to what waits for the person: a call that needs their yes, a
// question, a login. Which letters answer it is ./cardKeys.ts.
import type { SessionInfo } from "../proto/SessionInfo";
import { paneAction, type PaneAction } from "./bus";
import { chatState, stateWords, waitOf, type ChatState } from "./chatState";
import { allNeeds, isBusy, type SessionState } from "./store";
import { toast } from "./ui";
import { dropFocus, focusComposer, focusPane, getDraft, openSession, paneSession, paneState, switchWorkspace, toggleMaximize, workspace } from "./workspace";

/** What a chat that waits says of itself, the same wherever it is said: "Needs you: Delete 2 folders?". */
export function needsYouFor(s: SessionState | undefined): string {
  const now = chatState(s?.info.id);
  return now?.kind === "needs" ? stateWords(now) : "Needs you";
}

/** What a chat's state speaks of, in its own window: the card, the helpers, the work or why it stopped. Nothing while it rests until something happens. */
export function stateLeads(info: SessionInfo, now: ChatState): PaneAction | undefined {
  if (now.kind === "needs") return "waiting";
  if (waitOf(info, 0)?.helpers) return "helpers";
  return isBusy(info) || now.kind === "stopped" ? "work" : undefined;
}

/** …and there. What a helper needs stands in the chat it works for. */
export function goToState(paneId: string, info: SessionInfo, to: PaneAction) {
  if (!paneAction(paneId, to) && to === "waiting" && info.parent_id) focusTile(openSession(info.parent_id, { newPane: true }));
}

/** The tile whose next card has the keyboard once it is drawn, letters that were for a card (./cardKeys.ts), and when the
 *  keyboard came to one by itself. */
export const keyboard = { wanted: null as string | null, held: "", came: -Infinity };
export const keysOver = () => { keyboard.wanted = null; keyboard.held = ""; };

/**
 * The keyboard goes to a tile: to the card that waits there for the person, so its keys work,
 * unless they have begun to write in its message box and didn't ask for the card. Never on the word of a visual's page:
 * a shortcut it hands on (lib/visualFrame.ts) can be made up, and the next letters typed there would answer the card.
 */
export function focusTile(paneId: string | null = workspace.focused(), asked = false) {
  keysOver();
  if (window.event?.isTrusted === false || !paneId || paneState(paneId)?.kind !== "needs" || (!asked && getDraft(paneId).trim())) return focusComposer(paneId);
  // A key moved here, whatever the mouse did before: its ring and the card's keys show (lib/prefs.ts).
  document.documentElement.removeAttribute("data-pointer");
  // Off the tile it leaves at once: the next letter belongs to neither of the two message boxes.
  dropFocus();
  if (!paneAction(paneId, "waiting")) keyboard.wanted = paneId;
  // Who asked for a card that stands there can answer it at once.
  else if (asked) keyboard.came = -Infinity;
}

/** The keyboard goes to the card itself, where its keys work, or into the first field it has to fill in. Not under
 *  a finger: there the field would bring up the keyboard, over the card. */
export const focusCard = (card: HTMLElement) => {
  keyboard.came = performance.now();
  ((!document.documentElement.hasAttribute("data-touch") && card.querySelector<HTMLElement>(".need-field")) || card).focus({ preventScroll: true });
};

/** To a mosaic, and there to what waits for the person, the longest first (when that is on the screen already, to the next). */
export function goToMosaic(i: number) {
  const asks = workspace.orderOf(i).filter((id) => paneState(id)?.kind === "needs").sort((a, b) => (paneState(a)!.since ?? 0) - (paneState(b)!.since ?? 0));
  const next = asks[(asks.indexOf(i === workspace.active() ? workspace.focused()! : "") + 1) % asks.length];
  // (The one I am in, a tile in front of its others: all of them.)
  if (!next) return i === workspace.active() && workspace.mode() === "tile" && workspace.maximized() ? toggleMaximize() : switchWorkspace(i);
  focusPane(next);
  focusTile(next);
}

/** To the next chat that waits for the person: this one, then in the order of the list, the longest waiting first. */
export function nextNeed() {
  const all = allNeeds(), at = all.findIndex((i) => i.id === paneSession(workspace.focused() ?? "")?.info.id);
  const next = all[at < 0 ? 0 : (at + (document.activeElement?.closest(".need-card") ? 1 : 0)) % all.length];
  if (next) focusTile(openSession(next.id), true);
  else toast({ level: "info", message: "Nothing waits for you", timeout: 1600 });
}
