// The picture viewer: one full-screen viewer for every image in a chat (the
// user's attachments, pictures in the agent's replies, screenshots on tool
// cards). It lives outside the tiles, so nothing in a tile (a scroller, the
// phone's pager, a message that skips painting while off screen) can clip it,
// move it or take its touches. See components/Lightbox.tsx.
import { createSignal } from "solid-js";

export interface ViewImage {
  src: string;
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


/**
 * Images that open in the viewer when clicked: a message's attached images,
 * pictures in the agent's replies, a tool's output images.
 */
export const VIEWABLE = ".bubble-img img, .tool-images img, .msg-assistant img";

const viewImageOf = (img: HTMLImageElement): ViewImage => ({ src: img.currentSrc || img.src, alt: img.alt || "Image", name: img.dataset.name });

/** The images of the chat around `img`, in reading order, and where `img` is among them. */
export function chatImages(img: HTMLImageElement): { images: ViewImage[]; index: number } {
  const root = img.closest(".transcript") ?? img.parentElement;
  const all = root ? Array.from(root.querySelectorAll<HTMLImageElement>(VIEWABLE)).filter((i) => i.src && !i.closest("[data-noview]")) : [img];
  const index = all.indexOf(img);
  return index < 0 ? { images: [viewImageOf(img)], index: 0 } : { images: all.map(viewImageOf), index };
}

/** A click (or tap) on a viewable image anywhere opens the viewer with that chat's images. */
export function installViewerClicks(): () => void {
  const onClick = (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0) return;
    const t = e.target as Element | null;
    const hit = t?.closest?.(".bubble-img, .tool-images img, .msg-assistant img");
    if (!hit || hit.closest("[data-noview]")) return;
    const img = hit instanceof HTMLImageElement ? hit : hit.querySelector("img");
    if (!img?.src) return;
    // A long press opened the message's menu: that tap was for the menu.
    if (document.querySelector(".menu-pop")) return;
    e.preventDefault();
    const { images, index } = chatImages(img);
    openViewer(images, index);
  };
  document.addEventListener("click", onClick);
  return () => document.removeEventListener("click", onClick);
}
