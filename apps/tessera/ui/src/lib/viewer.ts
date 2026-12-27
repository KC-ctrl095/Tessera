// The picture viewer: one full-screen viewer for every image in a chat (the
// user's attachments, pictures in the agent's replies, screenshots on tool
// cards). It lives outside the tiles, so nothing in a tile (a scroller, the
// phone's pager, a message that skips painting while off screen) can clip it,
// move it or take its touches. See components/Lightbox.tsx.
import { createSignal } from "solid-js";

export interface ViewImage {
  src?: string;
  /** One of a chat: where it stands there. */
  el?: Element;
  alt: string;
  /** The file's own name, to save it under. */
  name?: string;
}

const [viewer, setViewer] = createSignal<{ images: ViewImage[]; index: number } | null>(null);
export { viewer };

/** Show `images`, starting at `index`. */
export function openViewer(images: ViewImage[], index = 0) {
  if (!images.length) return;
  setViewer({ images, index: Math.max(0, Math.min(index, images.length - 1)) });
}

export function closeViewer() {
  setViewer(null);
}


/** A click (or tap) on an image of a chat opens the viewer with it, which finds the others around it. */
export function installViewerClicks(): () => void {
  const onClick = (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0) return;
    const t = e.target as Element | null;
    const hit = t?.closest?.(".bubble-img, .tool-images :is(img, span.coming), .msg-assistant img");
    if (!hit || hit.closest("[data-noview]")) return;
    // A long press opened the message's menu: that tap was for the menu.
    if (document.querySelector(".menu-pop")) return;
    e.preventDefault();
    openViewer([{ alt: "", el: hit }]);
  };
  document.addEventListener("click", onClick);
  return () => document.removeEventListener("click", onClick);
}
