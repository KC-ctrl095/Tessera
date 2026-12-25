// Where typing goes on a computer. One rule: the tile that becomes the active one has the keyboard,
// whichever way that happened (the palette, the sidebar, a tab, a key, a tile that closed): in a chat its
// message box, or the card that waits there for an answer, in a note the text, in a file what is read.
// So the accent line and the cursor are never in two different tiles.
//
// With a mouse, the tile under the pointer is the active one: the focus follows the pointer from one
// chat to another, unless turned off in Settings. Typing with no text box focused
// lands in the message box of the chat under the pointer, else of the active one. No click needed.
//
// Never taken over: keys in any other field (titles, search, dialogs, the
// ask panel), boards' frames (their keys never reach the app), shortcuts
// (Ctrl, Alt, ⌘), IME composition, and anything while a menu, popover or
// dialog is open. Under a finger the keyboard comes when a box is touched, never by itself.
import { createEffect, createRoot, on } from "solid-js";
import { anyModalOpen } from "../components/primitives";
import { liveDrag } from "./dragState";
import { prefs } from "./prefs";
import { mosaicsOpen } from "./mosaicsPage";
import { holding, keysWait, typedOver } from "./cardKeys";
import { focusTile, keysOver } from "./needs";
import { dialog, overviewOpen, paletteOpen } from "./ui";
import { touchUi } from "./util";
import { came, dropFocus, focusComposer, focusPane, hasComposer, paneState, typeIntoComposer, workspace } from "./workspace";

const finePointer = matchMedia("(hover: hover) and (pointer: fine)");

/** The chat tile under the mouse on the mosaic on screen, if any. Not where it rests while a key goes to another. */
let hovered: string | null = null;
/** Where the mouse was: a page that moves under it is not a move. */
let mouse = "";
let composing = false;
/** 1: a press is under way, 2: it made its tile the active one. What it does with the keyboard is seen once it is over. */
let press = 0;

const paneAt = (t: EventTarget | null): string | null => {
  const el = (t as Element | null)?.closest?.(".workspace [data-pane-id]") as HTMLElement | null;
  const id = el?.dataset.paneId ?? null;
  return id && workspace.paneWorkspace(id) === workspace.active() ? id : null;
};

/** Something is over the tiles (a menu, a popover, a dialog, an overview page). */
const overlayOpen = () => mosaicsOpen() || paletteOpen() || !!dialog() || overviewOpen() || !!document.querySelector(".popover, .modal-backdrop, .overview");

/** A field of its own is focused: its keys stay there. */
function ownsKeys(el: Element | null): boolean {
  if (!el || el === document.body || el === document.documentElement) return false;
  if (el instanceof HTMLIFrameElement) return true;
  if (el.matches("input, textarea, select, [contenteditable]:not([contenteditable=false]), [role=textbox], [role=combobox]")) return true;
  return !!el.closest("[role=dialog], [role=menu], [role=listbox], .popover");
}

/** The message box of another tile has the keyboard (not a title, a search, a queued message…). */
const composerOf = (el: Element | null): string | null => {
  if (!(el instanceof HTMLTextAreaElement) || !el.closest(".composer")) return null;
  return (el.closest("[data-pane-id]") as HTMLElement | null)?.dataset.paneId ?? null;
};

/** The tile that has the keyboard is not the active one. */
const leftBehind = (el: Element | null) => !!el?.closest(".pane") && !el.closest(`[data-pane-id="${workspace.focused()}"]`);

/** The active tile takes the keyboard if nobody has it. What is marked stays marked. */
export function takeIfFree() {
  // A card was answered with a key: the next one has them.
  if (keysWait(workspace.focused())) return;
  const at = document.activeElement;
  // Pressed to come to a chat, its text needs no cursor. Pressed again, it has it for the arrow keys.
  const free = !at || at === document.body || (press === 2 && at.matches(".transcript"));
  if (!free && (!leftBehind(at) || ownsKeys(at))) return;
  if (!touchUi() && !overlayOpen() && getSelection()?.isCollapsed !== false) focusComposer();
}

function onArrival(id: string | null, quiet: boolean) {
  const at = document.activeElement, e = window.event;
  if (!quiet) hovered = null;
  if (!id) return void (leftBehind(at) && dropFocus());
  // A key of the app's own only comes from a real keyboard.
  if (touchUi() && !(e instanceof KeyboardEvent && (e.altKey || e.ctrlKey || e.metaKey))) {
    // The keyboard that is up goes along to a tile one can write in.
    if (leftBehind(at)) composerOf(at) && hasComposer(id) ? focusComposer(id) : dropFocus();
  } else if (quiet) {
    // (Under the mouse it stays where it is, also nowhere: what is typed finds its box.)
    if (press) press = 2;
    else if (hovered !== id) takeIfFree();
  } else if (!anyModalOpen()) {
    // Come with a key, the keys of a card that waits work at once. Under a mouse the next letter is for the message box.
    (e instanceof MouseEvent && (e.type !== "click" || e.detail) ? focusComposer : focusTile)(id);
  }
}

function onMove(e: PointerEvent) {
  const at = `${e.screenX} ${e.screenY}`;
  if (e.pointerType !== "mouse" || !finePointer.matches || at === mouse) return;
  mouse = at;
  const id = paneAt(e.target);
  hovered = id;
  // Any movement over a chat focuses it, not only entering it.
  if (!id || !prefs.focusFollowsMouse) return;
  // Only chats take the focus by hovering (a board takes it with a click).
  if (!hasComposer(id) || workspace.focused() === id) return;
  if (e.buttons || liveDrag() || composing || overlayOpen()) return;
  const active = document.activeElement;
  const from = composerOf(active);
  // Keys in another field stay there; the message box of the chat we leave follows us.
  if (!from && ownsKeys(active)) return;
  focusPane(id, true);
  if (from && from !== id) focusComposer(id);
}

function onKey(e: KeyboardEvent) {
  if (e.defaultPrevented || e.isComposing || composing) return;
  // AltGr makes characters (on Windows it arrives as Ctrl+Alt); other modifiers are shortcuts. Only a paste is for the box.
  const paste = (e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "v";
  if (!paste && !e.getModifierState?.("AltGraph") && (e.ctrlKey || e.metaKey || e.altKey)) return;
  const dead = e.key === "Dead";
  if (!dead && [...e.key].length !== 1) return;
  const id = hovered && !keysWait(workspace.focused()) && hasComposer(hovered) && workspace.paneWorkspace(hovered) === workspace.active() ? hovered : workspace.focused();
  if (!id || !hasComposer(id)) return;
  const active = document.activeElement;
  if (ownsKeys(active) || overlayOpen()) return;
  // Space and Enter belong to a focused button.
  if (e.key === " " && !holding() && active?.closest("button, a, [role=button], [tabindex]")) return;
  if (workspace.focused() !== id) focusPane(id, true);
  // An accent to come, or a paste: let the message box receive it itself.
  if (dead || paste) return focusComposer(id);
  e.preventDefault();
  const words = typedOver(id, e.key);
  if (words) typeIntoComposer(id, words);
}

let installed = false;
/** Install once, as soon as the app has settled (desktop and web; without a mouse only what is typed or pressed counts). */
export function installHoverTyping() {
  if (installed) return;
  installed = true;
  createRoot(() => createEffect(on([workspace.focused, came], ([id, how], was) => onArrival(id, !was || (how !== was[1] && how.quiet)))));
  document.addEventListener("pointermove", onMove, { passive: true });
  document.addEventListener("pointerleave", () => (hovered = null));
  window.addEventListener("blur", () => (hovered = null));
  addEventListener("pointerdown", () => { press = 1; keysOver(); }, true);
  // Its click has been and gone by then, and with it what that opened or focused.
  for (const over of ["pointerup", "pointercancel"]) addEventListener(over, () => setTimeout(() => {
    takeIfFree();
    press = 0;
  }), true);
  // The button a key pressed is gone, a menu closed: the next letter finds the tile again. (Not while a card waits
  // there: it takes the keyboard by itself, or the letter is for the message box, never an answer. Nor for Tab: past the
  // chat's last thing it goes on to what follows, and past the first one back.)
  let tabbed = false;
  addEventListener("keydown", (e) => (tabbed = e.key === "Tab"), true);
  addEventListener("keyup", () => !tabbed && paneState(workspace.focused() ?? "")?.kind !== "needs" && takeIfFree());
  document.addEventListener("compositionstart", () => (composing = true), true);
  document.addEventListener("compositionend", () => (composing = false), true);
  window.addEventListener("keydown", onKey);
}
