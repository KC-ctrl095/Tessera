// A big picture of a message comes apart from its words (proto `PictureRef`). It is asked for shortly before it is seen
// (`watchRow`), and shown from an address of its own: the browser reads and decodes it beside the page's work. Loads with
// what shows such a picture.
import type { PictureRef } from "../proto/PictureRef";
import type { ImagePart } from "./images";
import { hold, take, wholeOf } from "./mediaStore";
import { watchNear } from "./visualFrame";

export type Told = PictureRef & { mime: string };
export const toldOf = ({ data, mime }: ImagePart): Told | undefined => (typeof data === "string" ? undefined : { ...data, mime });

/** One address for all who show a picture, as long as somebody does. */
const shown = new Map<string, { url: string; blob: Blob; by: number; letGo: () => void }>();
/** The picture behind such an address. */
export const blobAt = (url: string) => [...shown.values()].find((s) => s.url === url)?.blob;
/** Which picture stands there, for the viewer: also where it is still on its way. */
export const toldAt = new WeakMap<Element, Told>();

function show(at: Told): string | undefined {
  let s = shown.get(at.id);
  const whole = s ? undefined : wholeOf(at.id);
  if (whole) {
    const blob = new Blob([whole], { type: at.mime });
    shown.set(at.id, (s = { url: URL.createObjectURL(blob), blob, by: 0, letGo: hold(at.id) }));
  }
  if (s) s.by++;
  return s?.url;
}

function hide(id: string) {
  const s = shown.get(id)!;
  if (--s.by) return;
  shown.delete(id);
  URL.revokeObjectURL(s.url);
  s.letGo();
}

/**
 * `here` gets the picture's address once there is one (at once, when it came before); it is good until what this returns
 * is called. `off`: how far it is from what is looked at now, where it is only in view.
 */
export function want(at: Told, rank: 1 | 2, here: (url: string) => void, failed: () => void, off?: () => number): () => void {
  let left = false, has = false;
  const came = () => {
    const url = left ? undefined : show(at);
    if (!url) return;
    has = true;
    here(url);
  };
  came();
  const got = has ? undefined : take(at, { rank, max: Infinity, off });
  got?.blob.then(came, () => left || failed());
  return () => {
    left = true;
    got?.stop();
    if (has) hide(at.id);
  };
}

/**
 * Tells whether the pictures in `box` are to be asked for: for somebody who goes through the chat from one and a half
 * screens on, so that they are here when they are seen. At its end, where a chat opens and is followed, only what is in
 * view: most people never go up. Its row is watched, for nothing inside a row the browser doesn't draw is ever near.
 */
export function watchRow(box: HTMLElement, near: (is: boolean) => void): () => void {
  const row = box.closest<HTMLElement>(".item") ?? box, chat = row.closest(".transcript");
  let off: (() => void) | undefined;
  const watch = () => { off?.(); off = watchNear(row, near, chat?.hasAttribute("data-reading") ? "150% 0px" : "0px"); };
  const reading = new MutationObserver(watch);
  if (chat) reading.observe(chat, { attributeFilter: ["data-reading"] });
  watch();
  return () => { reading.disconnect(); off!(); };
}
