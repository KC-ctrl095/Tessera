// Whether a press on a card that waits for the person (an approval, a question) was meant for it. A page in a visual can ask
// for quick presses and see to it that the card is under the next one: what covered it closes, the page gets lower or
// scrolls the chat, or the agent asks just then. So a card takes a finger's or a mouse's press once it has been in sight and
// has hardly moved for half a second, whatever moved it, the person's own scrolling too: nobody can tell that from a page's.
// An answer that is written above it line by line is no hindrance. (A page always comes to the buttons over the card's own
// title and text, and a press on those begins the half second again.) After a press that came too early the card's answers
// are drawn weaker until it takes one (`data-early`, styles/ask.css).
import { onCleanup } from "solid-js";

const REST_MS = 500, LOOK_MS = 200;
/** How far its answers may have come within that: up, or sideways, less than the card's title and text are high. Down there
 *  is no page they could come from: some lines of an answer. `LOW`: where little stands over them (`data-low="all"`). */
const UP = 48, LOW = 8, DOWN = 160;
/** `past`: where its answers were in the last half second. `over`: which buttons something else lies on, or are out of sight. */
type Seen = { past: { t: number; x: number; y: number }[]; over: boolean[]; since: number };
const cards = new Map<HTMLElement, Seen>();

/** Whether it is too early for an answer, by a press or a key. */
export function tooEarly(card: HTMLElement) {
  const was = cards.get(card), t = performance.now(), { left: x, top: y } = (card.querySelector(".need-actions") ?? card).getBoundingClientRect();
  const over = [...card.querySelectorAll("button")].map((b) => {
    const r = b.getBoundingClientRect();
    return !card.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
  });
  const since = !was || was.over.some((o, i) => o && !over[i]) ? t : was.since;
  // (The last one from before that is where it was when the half second began.)
  const past = [...(was?.past ?? []), { t, x, y }].filter((_, i, all) => !(all[i + 1]?.t <= t - REST_MS));
  cards.set(card, { past, over, since });
  const up = card.dataset.low === "all" ? LOW : UP;
  const early = t - since < REST_MS || past.some((p) => p.y - y > up || y - p.y > DOWN || Math.abs(x - p.x) > up);
  if (!early) card.removeAttribute("data-early");
  return early;
}
const all = () => cards.forEach((_, card) => tooEarly(card));
/** It counts from now: pressed too early or beside the buttons, or another app was in front of it. */
const again = (card: HTMLElement) => { cards.get(card)!.since = performance.now(); };

/** The button a finger or the mouse went down on, and whether that was too early. A new line above the card can push it away
 *  before they let go: the browser gives such a press to what lies there by then, or to nobody. It was meant for this button,
 *  and for no other that comes under it. */
let held: { button: HTMLElement; early: boolean; id: number; x: number; y: number } | undefined;
const stays = (e: MouseEvent, h: { x: number; y: number }) => Math.hypot(e.clientX - h.x, e.clientY - h.y) < 8;
addEventListener("pointerup", (e) => {
  const h = held;
  // What the browser makes of it comes next, or never: the finger scrolled.
  setTimeout(() => { if (held === h) held = undefined; }, 300);
  if (h?.id !== e.pointerId || h.early || !h.button.isConnected || !h.button.matches(":enabled") || !stays(e, h) || h.button.contains(document.elementFromPoint(e.clientX, e.clientY))) return;
  const others = (c: MouseEvent) => { if (c.isTrusted && stays(c, h)) { c.preventDefault(); c.stopImmediatePropagation(); } };
  addEventListener("click", others, true);
  setTimeout(() => removeEventListener("click", others, true), 300);
  h.button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, clientX: h.x, clientY: h.y }));
}, true);
// (Let go somewhere the page doesn't see: the next press is another one.)
for (const over of ["pointercancel", "pointerdown"]) addEventListener(over, () => { held = undefined; }, true);
addEventListener("scroll", all, { capture: true, passive: true });
document.addEventListener("visibilitychange", () => { if (!document.hidden) cards.forEach((_, card) => again(card)); });
let timer: ReturnType<typeof setInterval> | undefined;

/** The answers of this card take a press as said above. For keys there is more to it (./cardKeys.ts). */
export function pressable(card: HTMLElement) {
  tooEarly(card);
  timer ??= setInterval(all, LOOK_MS);
  card.addEventListener("pointerdown", (e) => {
    const early = tooEarly(card), on = e.target as Element, button = on.closest<HTMLElement>("button");
    // (What the answer is written or drawn into is no way to the buttons.)
    if (early || !on.closest("button, input, textarea, canvas")) again(card);
    held = button && !e.button ? { button, early, id: e.pointerId, x: e.clientX, y: e.clientY } : undefined;
  }, true);
  card.addEventListener("click", (e) => {
    const h = held, button = (e.target as Element).closest("button:not(.need-details)");
    held = undefined;
    // (What began on one answer is for no other one, however the two came to change places.)
    if (!e.detail || !button || !(h ? h.button !== button || h.early : tooEarly(card))) return;
    again(card);
    card.setAttribute("data-early", "");
    setTimeout(all, REST_MS);
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);
  onCleanup(() => {
    cards.delete(card);
    if (!cards.size) timer = void clearInterval(timer);
  });
}
