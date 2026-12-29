// What the first screen needs of Tessera's own updates: the mark on Settings, and that the server is away
// because it takes a new version. Everything else (asking, installing, the page) comes later: updates.ts.
import { createSignal } from "solid-js";
import { state } from "./store";
import { lsGet, lsSet } from "./util";

/** A new version nobody has looked at on this device. */
export const [updateNews, setUpdateNews] = createSignal(false);

/** Away for longer, and it isn't the update any more: the bar says Offline again, the page what to do. */
export const UPDATE_PATIENCE = 180_000;

/** The server is about to start again as this version. Kept over a reload: the app may open while it is away. */
export interface Restart { version: string; since: number; server: string | null }
const KEY = "tessera.updating";
const [restart, set] = createSignal<Restart | null>(null);
export { restart };
let timer: ReturnType<typeof setTimeout> | undefined;

export function setRestart(next: Restart | null) {
  clearTimeout(timer);
  const left = next ? Math.min(UPDATE_PATIENCE, next.since + UPDATE_PATIENCE - Date.now()) : 0;
  if (left > 0) timer = setTimeout(setRestart, left, null);
  set(left > 0 ? next : null);
  lsSet(KEY, left > 0 ? next : undefined);
}
const kept = lsGet<Restart | null>(KEY, null);
if (kept?.version) setRestart(kept);

export const thisServer = () => state.conn.serverId ?? state.config?.active ?? null;
/** The version the server is away for right now. */
export const awayFor = () => {
  const r = restart();
  return r && state.conn.state !== "connected" && r.server === thisServer() ? r.version : undefined;
};
