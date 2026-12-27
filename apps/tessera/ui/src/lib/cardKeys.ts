// The keyboard and the cards that wait for the person (./needs.ts): which card has it, and which letters are an answer.
// Comes with the first such card, and with ./hoverType.ts once the tiles are on screen.
import { createEffect } from "solid-js";
import { focusCard, keyboard, keysOver } from "./needs";
import { saysState } from "./told";
import { paneState, workspace } from "./workspace";

/** When a card answered here made way for the next one: a double press must not answer that one too. */
let gave = -Infinity;
export const cardAnswered = () => { gave = performance.now(); };
export const pressedTwice = () => performance.now() - gave < 500;

/** An answer leaves a card here: with a key (or one on its button), if no pointer pressed it. The next card of this tile
 *  has the keyboard then, until they write, press or go elsewhere. */
export const answering = (paneId = "") => { if ((window.event as UIEvent | undefined)?.detail === 0) keyboard.wanted = paneId; };
export const keysWait = (paneId: string | null) => !!paneId && keyboard.wanted === paneId && document.activeElement === document.body
  && /^(needs|wait|work)/.test(paneState(paneId)?.kind ?? "");

/** Letters that answer a card, typed where none could take them: the next one isn't there yet, or came this very moment.
 *  With a word that goes on they are for the message box, all of them. A lone one was for a card and never lands there. */
let heldAt = 0;
export const holding = () => (performance.now() - heldAt < 2000 ? keyboard.held : "");
const hold = (key: string) => {
  keyboard.held = holding() + key;
  gave = heldAt = performance.now();
};
/** Whether a card's key is no answer: a page made it up, it is the rest of a word begun before the keyboard came here by
 *  itself, it came as a second press, or before the card could be read (`early`: ./cardPress.ts, as for a finger). */
export const tooSoon = (e: KeyboardEvent, early: boolean) => !e.isTrusted || ((early || pressedTwice() || performance.now() - keyboard.came < 500) && (hold(e.key), true));
/** What a key typed over a tile puts into its message box. */
export function typedOver(paneId: string, key: string): string {
  const words = holding() + key;
  if (/^[yan1-9]$/i.test(key) && (keysWait(paneId) || holding())) return hold(key), "";
  keysOver();
  return words;
}

/** A card has been drawn in a tile. */
export function cardShown(paneId: string, card: HTMLElement) {
  createEffect(() => saysState(paneId, "needs", card.querySelector(".need-title")!));
  const buttons = card.querySelector(".need-actions");
  if (buttons) createEffect(() => saysState(paneId, "answers", buttons, 0));
  if (keyboard.wanted !== paneId || workspace.focused() !== paneId) return;
  requestAnimationFrame(() => {
    // (Who reads further up doesn't see it.)
    if (!card.isConnected || !keysWait(paneId) || card.closest("[data-reading]")) return;
    keysOver();
    document.documentElement.removeAttribute("data-pointer");
    focusCard(card);
  });
}
