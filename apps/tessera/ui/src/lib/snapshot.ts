// The part of "the agent sees what you see" that is always there: the
// device's switch, and the server's requests handed on to lib/look.ts, which
// finds the visual on the screen and takes its picture (loaded when first
// asked for).
import { createSignal } from "solid-js";
import type { SnapshotImage } from "../proto/SnapshotImage";
import { backend } from "./backend";
import { isTauri, lsGet, lsSet } from "./util";

// ── the per-device switch ─────────────────────────────────────────────────

const KEY = "tessera.agentLooks";
const [looksOn, setLooksOn] = createSignal<boolean>(lsGet<boolean>(KEY, true) !== false);
/** Agents may look at whiteboard tiles on this device's screen (default on). */
export const agentLooks = looksOn;
export function setAgentLooks(on: boolean) {
  setLooksOn(on);
  lsSet(KEY, on);
}

/** This app can take pictures of tiles at all (the desktop or phone app; not a browser). */
export const canCaptureHere = isTauri;

const look = () => import("./look");

/**
 * A picture of a whiteboard tile's content (for "Ask about this"), or null
 * when this device can't take one or the tile isn't on screen. Only call it
 * on the user's own request.
 */
export const captureTile = async (paneId: string): Promise<SnapshotImage | null> => (await look()).captureTile(paneId);

backend.onEvent((e) => {
  if (e.type !== "board_snapshot_request") return;
  if (typeof e.request_id !== "string" || typeof e.board_id !== "string") return;
  void look().then((m) => m.answer(e.request_id, e.board_id));
});
