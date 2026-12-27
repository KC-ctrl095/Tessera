// The frame a shared picture or video takes in the chat, known before its bytes
// (and before the part that draws it: components/chat/SharedMedia.tsx) are here.
import type { SharedFile } from "../proto/SharedFile";

export type MediaKind = "picture" | "video" | "audio";
const KINDS: [MediaKind, RegExp][] = [
  ["picture", /^image\/(png|jpeg|gif|webp|bmp|avif|svg\+xml)$|\.(png|jpe?g|gif|webp|bmp|avif|svg)$/i],
  ["video", /^video\/|\.(mp4|m4v|webm|mov|ogv)$/i],
  ["audio", /^audio\/|\.(mp3|m4a|aac|ogg|oga|opus|wav|flac)$/i],
];
/** What a file is to see or hear in the chat; anything else keeps its card. */
export const mediaKind = (f: Pick<SharedFile, "name" | "mime">) => KINDS.find(([, is]) => is.test(f.mime) || is.test(f.name))?.[0];

/** As wide as the file, within the column and a share of the screen's height, in its own shape. */
export const mediaShape = (w: number, h: number) => ({
  width: `min(100%, ${w}px, calc(var(--media-max) * ${(w / h).toFixed(4)}))`,
  "aspect-ratio": `${w} / ${h}`,
});

/** A bigger file waits for a tap, as one line; on a connection that costs money, much sooner. */
export const waitsForTap = (size: number, metered: boolean) => size > (metered ? 5 : 30) << 20;

/** A file's frame while its size isn't known. */
export const DEFAULT_SIZE: [number, number] = [640, 360];
/** The size a file says it has (older servers don't). */
export function mediaSize(f: SharedFile): [number, number] | undefined {
  const { width, height } = f as SharedFile & { width?: number; height?: number };
  return width && height ? [width, height] : undefined;
}
