// Where a tile says by itself what its chat is doing: the card that waits for the person, its turn's own line, the words
// that are being written, the notice of why it stopped. The line over the message box (components/chat/Activity.tsx) has
// the words only while none of them can be read, and each of them stands for its own kind of state alone: that the end of
// an answer is in view says nothing of what the chat waits for now.
import { createEffect, createMemo, onCleanup } from "solid-js";
import { createStore } from "solid-js/store";
import type { ChatState } from "./chatState";
import { seenPanes } from "./workspace";

/** What a place can say: what is needed of the person (and where that is answered), what the turn at work does or waits for,
 *  that it writes, why it stopped. */
type Says = "needs" | "answers" | "turn" | "writes" | "stopped";
const BY: Partial<Record<ChatState["kind"], Says[]>> = { needs: ["needs"], working: ["turn", "writes"], waiting: ["turn"], stopped: ["stopped"] };

/** By tile: how many places say what can be read now, and whether the reader is away from the end. */
const [seen, setSeen] = createStore<Record<string, number | boolean>>({});

/** Whether the tile tells a state of this kind itself, where the reader can see it. */
export const saidHere = (paneId: string, kind: ChatState["kind"]) => !!BY[kind]?.some((by) => seen[paneId + by]);

/** Some of what answers a card is in view: nothing may lie over it. */
export const answersHere = (paneId: string) => !!seen[paneId + "answers"];

/** The reader is away from the chat's end: the line lies over the page, and the way back stands over that. */
export const readerAway = (paneId: string, away: boolean) => setSeen(paneId, away);

/** How high the line's place is (px, styles/chat.css): nothing where the header says it. */
export const linePlace = (page: Element) => parseFloat(getComputedStyle(page).getPropertyValue("--status")) || 0;
/** How much of the page's end the way back stands on. */
export const covered = (page: Element) => 44 + linePlace(page);

/** `el` says it, for as long as the effect lives that calls this, while this much of it is in view. */
export function saysState(paneId: string, says: Says, el: Element, much = 0.8) {
  let there = false;
  const tell = (now: boolean) => { if (now !== there) setSeen(paneId + says, (n) => (Number(n) || 0) + ((there = now) ? 1 : -1)); };
  onCleanup(() => tell(false));
  // (With its whole tile out of sight it stays as it was, and is looked at again after that: no line comes for a blink.)
  const tileSeen = createMemo(() => seenPanes().split(" ").includes(paneId));
  createEffect(() => {
    if (!tileSeen()) return;
    // Cut off by an edge nobody can read it.
    const io = new IntersectionObserver((e) => tell(e.at(-1)!.intersectionRatio > much), { root: el.closest(".transcript"), rootMargin: `0px 0px -${seen[paneId] ? linePlace(el) : 0}px`, threshold: much });
    io.observe(el);
    onCleanup(() => io.disconnect());
  });
}
