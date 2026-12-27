// Marked text stays in the chat where it began, however far the mouse slips over its edge. A browser marks all
// that lies between two places, seen or not: a whole other chat came along when one sentence was copied.
// Loads once the app has settled (App.tsx).
export {};

/** What can be marked together: a chat's conversation, else all of a tile. */
const homeOf = (n?: Node | null) => (n instanceof Element ? n : n?.parentElement)?.closest(".transcript-inner, .pane");

/** Where the marking began that the mouse is still held down for, and where the mouse is. */
let home: Element | null | undefined;
let down = false;
let x = 0;
let y = 0;
let frame = 0;
/** What was pressed or typed in last. */
let last: Node | null = null;

/** The place in the text of `page` nearest to the mouse. */
function nearest(page: Element): [Node, number] | undefined {
  const view = (page.closest(".transcript") ?? page).getBoundingClientRect(), text = page.getBoundingClientRect(), pad = getComputedStyle(page);
  const px = Math.min(Math.max(x, text.left + parseFloat(pad.paddingLeft) + 1), text.right - parseFloat(pad.paddingRight) - 1);
  const py = Math.min(Math.max(y, view.top + 1), view.bottom - 1);
  // Past the message box, which lies over the end of the page.
  for (let up = 0; up < view.height; up += 12) {
    const at = document.caretPositionFromPoint?.(px, py - up), range = at ? null : document.caretRangeFromPoint?.(px, py - up);
    const node = at?.offsetNode ?? range?.startContainer;
    if (node && page.contains(node)) return [node, at?.offset ?? range!.startOffset];
  }
}

/** The browser goes on marking up to the mouse, also by itself as the page scrolls: put right in every frame, before it is seen. */
function hold() {
  frame = 0;
  const marked = getSelection()!, at = home?.contains(marked.anchorNode) ? nearest(home) : undefined;
  if (at) marked.extend(...at);
  if (down && at) frame = requestAnimationFrame(hold);
  else if (!down) home = null;
}

addEventListener("pointerdown", (e) => {
  down = e.button === 0;
  home = null;
  last = e.target as Node;
}, true);
addEventListener("focusin", (e) => { last = e.target as Node; }, true);
document.addEventListener("selectstart", (e) => { if (down) home = homeOf(e.target as Node); }, true);
addEventListener("pointermove", (e) => {
  // (Let go over a page in a tile nobody hears of it here.)
  down &&= !!(e.buttons & 1);
  if (!home) return;
  x = e.clientX;
  y = e.clientY;
  if (!home.contains(e.target as Node)) frame ||= requestAnimationFrame(hold);
  else if (frame) {
    cancelAnimationFrame(frame);
    frame = 0;
  }
}, true);
for (const end of ["pointerup", "pointercancel", "dragstart"]) addEventListener(end, () => {
  down = false;
  if (!frame) home = null;
}, true);

// Without the mouse: the keyboard, "Select all", the handles on a touch screen. And begun beside the tiles.
document.addEventListener("selectionchange", (e) => {
  // (Every key typed tells of one too, by its text field. Nothing of the page is marked then, and to ask makes the browser lay it all out.)
  if (home || e.target !== document) return;
  const marked = getSelection()!;
  if (marked.isCollapsed || !marked.rangeCount) return;
  const from = homeOf(marked.anchorNode), to = homeOf(marked.focusNode), range = marked.getRangeAt(0);
  const forward = range.startContainer === marked.anchorNode && range.startOffset === marked.anchorOffset;
  if (from) {
    if (from !== to && !from.contains(to ?? null)) marked.extend(from, forward ? from.childNodes.length : 0);
  } else if (to) marked.setBaseAndExtent(to, forward ? 0 : to.childNodes.length, marked.focusNode!, marked.focusOffset);
  else if (!document.querySelector("[aria-modal=true]") && [...document.querySelectorAll(".pane")].some((tile) => range.intersectsNode(tile))) {
    const tile = homeOf(last)?.closest(".pane") ?? document.querySelector(".pane.focused");
    const page = tile?.querySelector(".transcript-inner") ?? tile;
    if (page) marked.selectAllChildren(page);
  }
});
