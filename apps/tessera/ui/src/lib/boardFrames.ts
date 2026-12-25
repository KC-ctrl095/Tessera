// The shell's board frames and snapshots. They load with what draws boards, note previews and
// visuals, not on the first screen.
import { native } from "./native";
import { isTauri } from "./util";

// ── whiteboards ──────────────────────────────────────────────────────────
// Board content is untrusted. The shell serves an HTML board from its own
// origin (no network, its own CSP: a custom protocol on phones, a
// token-guarded loopback server on desktops) and proxies a `local`
// board's web app to a device-local port; the UI only frames what these
// return. Each resolves to `null` in a browser or a shell without them.

/**
 * Pin the effective parent frame policy before any untrusted page is loaded.
 * Parent CSP is the cross-platform backstop for subframe self-navigation,
 * including WebViews that omit native navigation callbacks for subframes.
 */
let framesPinned = false;
export function pinFrames(url: string | null) {
  if (framesPinned || !url) return;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return;
  }
  if (!/^\/(board|preview)\//.test(u.pathname)) return;
  let origin: string;
  if (isTauri) {
    if (u.protocol !== "http:" || !((u.hostname === "127.0.0.1" && u.port) || (u.hostname === "tessera-board.localhost" && !u.port))) return;
    origin = u.origin;
  } else {
    if (u.protocol !== "http:" && u.protocol !== "https:") return;
    origin = u.origin;
  }
  const meta = document.createElement("meta");
  meta.httpEquiv = "Content-Security-Policy";
  meta.content = `frame-src ${origin}/board/ ${origin}/preview/`;
  document.head.append(meta);
  framesPinned = true;
}
const pinned = async (url: Promise<string | null>) => {
  const u = await url;
  pinFrames(u);
  return u;
};

/** A URL on the board origin serving this version of an HTML board (append `?theme=light` for light; keep the query, it may carry a token). */
export const boardFrameUrl = (id: string, version: number) => pinned(native<string>("board_frame_url", { id, version }));
/** `http://127.0.0.1:<port>/…?__tessera=<token>`: this device's proxy to a `local` board's web app (keep the query). For the browser (`external`) it is named `<random>.localhost`, so the page shares no cookies with other services on this computer. */
export const boardLocalUrl = (id: string, external = false) => native<string>("board_local_url", { id, external });
/** A URL on the board origin serving `html` (a note's HTML, previewed) like an HTML board (append `?theme=light` for light). */
export const previewFrameUrl = (html: string) => pinned(native<string>("preview_frame_url", { html }));

// ── board snapshots ("the agent sees what you see") ─────────────────────
// lib/look.ts calls this with the rect of a board's own content, measured
// while it is on screen (an inline visual's Save does too). The shell copies
// exactly that rect of the app's own web view (frames included), scales it
// to ≤1600 px on the long side and returns it; nothing is stored. `null` in
// a browser or a shell that can't (macOS desktops, for now).

/** A rect in CSS pixels, and the viewport it is measured in. */
export interface CaptureRect {
  x: number;
  y: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
}

/** As `SnapshotImage` in the protocol: base64 PNG or JPEG. */
export interface CapturedImage {
  mime: string;
  data: string;
  width: number;
  height: number;
}

export const boardCapture = (rect: CaptureRect) => native<CapturedImage>("board_capture", { rect });
