// How a web browser at `/web/` draws an agent's page. Only the app's own files may come through the
// web address, so the page itself never does: the frame opens an empty, sandboxed page of the
// server's (`/web/visual/`, the same for everyone, no network, no origin of its own), asks for its
// HTML, and gets what this app already holds from the encrypted connection.

/** The pages asked for lately, by the random key in their frame's address (after the #: never sent). */
const pages = new Map<string, string>();
const KEPT = 64;

/** How often a frame here loads by itself: the empty page, then the visual written into it. */
export const HOST_LOADS = 2;

/** Where to frame `html`, drawn as `look` says. */
export function webPageSrc(html: string, look: Record<string, string>): string {
  if (!pages.size) addEventListener("message", onAsk);
  const key = crypto.randomUUID();
  pages.set(key, html);
  if (pages.size > KEPT) pages.delete(pages.keys().next().value!);
  const url = new URL("/web/visual/", location.origin);
  for (const [k, v] of Object.entries(look)) url.searchParams.set(k, v);
  url.hash = key;
  return url.toString();
}

/** A frame of ours gets the page it was made for, and only that. */
function onAsk(e: MessageEvent) {
  // Sandboxed frames have no origin; naming one is impossible, so the frame's window is the address.
  if (e.origin !== "null" || e.data?.tessera !== "page?") return;
  const frame = [...document.querySelectorAll("iframe")].find((f) => f.contentWindow === e.source);
  const html = frame && pages.get(new URL(frame.src).hash.slice(1));
  if (html !== undefined) frame!.contentWindow!.postMessage({ tessera: "page", html }, "*");
}
