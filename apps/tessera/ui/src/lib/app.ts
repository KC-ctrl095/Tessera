// App lifecycle: server selection, connection status → bootstrap, onboarding.
import { createSignal } from "solid-js";
import { backend } from "./backend";
import { applyEvent, bootstrap, resetServerState, setState, state } from "./store";
import { appResumed } from "./native";
import { resetAlerts, watchAlerts } from "./alerts";
import { resetInbox } from "./inboxState";
import { watchInbox } from "./notificationInbox";
import { watchFiles } from "./files";
// Answer snapshot requests even when this device has no board tile open.
import "./snapshot";
import { looked, type ClientConfig, type ConnectionStatus, type PairParams, type SavedServer } from "./transport";
import { setOfflineLate, toastError } from "./ui";
import { sayHello } from "./devices";
import { restoreUnsent } from "./send";
import { watchPresence } from "./startupPresence";
import { awayFor } from "./updateState";
import { lsGet } from "./util";
import { loadWorkspace, retireSignIn } from "./workspace";

/** `out`: the server signed this device out (components/SignedOut.tsx). */
export type Phase = "boot" | "onboarding" | "app" | "out";
export const [phase, setPhase] = createSignal<Phase>("boot");

/** What a signed-out device shows until the person goes on. */
export const OUT = "tessera.signedOut";

export let currentServer: string | null = null;
/** Without a server, until one is chosen. */
export const noServer = () => { currentServer = null; };
let started = false;
/** Whether the connection takes questions. */
let up = false;

function selectServerLocal(id: string) {
  if (currentServer === id) return;
  backend.selectServer?.(id);
  // Nothing of one server's notifications stays on screen for another.
  resetInbox();
  resetAlerts();
  if (currentServer) resetServerState();
  currentServer = id;
  loadWorkspace(id);
  restoreUnsent();
}

let grace: ReturnType<typeof setInterval> | undefined;
/** Offline is said once it lasts. Counted awake: a phone that slept through it gets the same grace. */
function sayOffline(down: boolean) {
  if (!down) {
    clearInterval(grace);
    grace = undefined;
    return setOfflineLate(false);
  }
  let left = 3;
  grace ??= setInterval(() => { if (!--left) { clearInterval(grace); setOfflineLate(true); } }, 500);
}

function onStatus(s: ConnectionStatus) {
  if (backend.kind === "tauri" && s.serverId && s.serverId !== currentServer) return;
  if (phase() === "out") return;
  const prev = state.conn.state;
  setState("conn", s);
  // (The browser's can carry questions a round trip before it is `connected`.)
  const was = up;
  up = s.state === "connected" || !!s.epoch;
  // At once nothing of it is on the screen, and then nothing on the device.
  if (s.signedOut) return setPhase("out");
  sayOffline(s.state === "connecting" || s.state === "offline");
  if (s.serverId && s.serverId !== currentServer) selectServerLocal(s.serverId);
  // That the line is gone, or that we weren't let in, the connection's own words say.
  // (No answer in two minutes, and the line stands: a new one.)
  if (up && !was) bootstrap().catch((e) => /^request timed out$/i.test(e?.message) ? void retryNow() : ["transport", "not_sent"].includes(e?.code) || e?.reason === "connection" || toastError(e, "Could not sync with the server"));
  if (s.state === "connected" && prev !== "connected") {
    // What this device is (Settings → Devices), and its name as the server has it.
    void sayHello().then((d) => d && rememberDeviceName(d.name)).catch((e) => toastError(e, "Could not save this device's name"));
  }
}

/** Keep the name this device goes by on the server (renamed on any device) for Settings → Connection. */
export async function rememberDeviceName(name: string) {
  const s = activeServer();
  if (!s || !name || s.deviceName === name) return;
  const cfg = await reloadConfig();
  await backend.saveConfig({ ...cfg, servers: cfg.servers.map((x) => (x.id === s.id ? { ...x, deviceName: name } : x)) });
  await reloadConfig();
}


export async function reloadConfig(): Promise<ClientConfig> {
  const cfg = await backend.getConfig();
  setState("config", cfg);
  return cfg;
}

export async function startApp() {
  if (started) return;
  started = true;
  // Back in front (screen on, app switched to, network back): let the shell
  // check the connection at once instead of waiting for a timeout.
  document.addEventListener("visibilitychange", () => looked() && appResumed());
  window.addEventListener("focus", appResumed);
  window.addEventListener("online", appResumed);
  // Away, the shell tries ever more rarely; while somebody looks or types, it doesn't.
  const again = () => looked() && state.conn.state === "offline" && appResumed();
  if (backend.kind === "tauri") {
    setInterval(again, 2000);
    document.addEventListener("keydown", again, true);
  }
  requestAnimationFrame(() => setTimeout(() => {
    try { watchPresence(); }
    catch (e) { toastError(e, "Couldn't set up notifications on this device"); }
  }, 0));
  watchAlerts();
  watchFiles();
  backend.onEvent(applyEvent);
  backend.onStatus(onStatus);
  watchInbox();
  // The shell kept a server's addresses up with what it said (remote access set up or changed).
  backend.onConfigChanged?.(() => void reloadConfig());
  const cfg = await reloadConfig();
  const active = cfg.servers.find((s) => s.id === cfg.active);
  if (!active || lsGet(OUT, 0)) {
    setPhase(lsGet(OUT, 0) ? "out" : "onboarding");
    return;
  }
  selectServerLocal(active.id);
  setPhase("app");
  try {
    await backend.connect();
  } catch (e) {
    toastError(e, "Could not connect");
  }
}

/**
 * Pair with a server and connect. `stay` keeps the pairing screen up until
 * the next one is ready (lib/enterApp.ts).
 */
export async function pairAndConnect(p: PairParams, opts: { stay?: boolean } = {}): Promise<SavedServer> {
  const saved = await backend.pair(p);
  retireSignIn();
  const cfg = await reloadConfig();
  setState("everConnected", false);
  selectServerLocal(saved.id);
  if (!opts.stay) setPhase("app");
  await adoptConnection(saved.id);
  // The Tauri side adds the key fingerprint; prefer the stored copy.
  return cfg.servers.find((s) => s.id === saved.id) ?? saved;
}

/**
 * The desktop shell started (or found) a server on this computer, saved it
 * and connected — no pairing code needed. Adopt it; `enterApp` goes on from there.
 */
export async function adoptLocalServer(id: string) {
  await reloadConfig();
  setState("everConnected", false);
  selectServerLocal(id);
  await adoptConnection(id);
}

/**
 * Follow a connection the shell has just made (pairing, a local server)
 * rather than starting it over, which would cut the first sync short. The
 * browser opens its socket here.
 */
async function adoptConnection(id: string) {
  await backend.switchTo(id, { keep: true });
  // Synced before this screen caught up: sync again so the app opens.
  if (state.conn.state === "connected" && state.conn.serverId === id && !state.everConnected)
    bootstrap().catch((e) => toastError(e, "Could not sync with the server"));
}

export async function switchServer(id: string) {
  if (id === currentServer && state.conn.state === "connected") return;
  setState("everConnected", false);
  selectServerLocal(id);
  await backend.switchTo(id);
  await reloadConfig();
}

export async function retryNow() {
  try {
    if (backend.kind === "tauri" && currentServer) await backend.switchTo(currentServer);
    else await backend.connect();
  } catch (e) {
    toastError(e, "Retry failed");
  }
}

export const activeServer = () => state.config?.servers.find((s) => s.id === (state.conn.serverId ?? state.config?.active));

/** Pair from a scanned or pasted pairing link (the apps). Like `pairAndConnect`, but everything comes from the link. */
export async function pairLinkAndConnect(link: string, deviceName: string, opts: { stay?: boolean } = {}): Promise<SavedServer> {
  if (!backend.pairLink) throw new Error("Scanning a pairing code needs the Tessera app.");
  const saved = await backend.pairLink(link, deviceName);
  retireSignIn();
  const cfg = await reloadConfig();
  setState("everConnected", false);
  selectServerLocal(saved.id);
  if (!opts.stay) setPhase("app");
  // The Rust side already connected; this only syncs the UI's status.
  await adoptConnection(saved.id);
  return { ...(cfg.servers.find((s) => s.id === saved.id) ?? saved), fingerprint: saved.fingerprint ?? cfg.servers.find((s) => s.id === saved.id)?.fingerprint };
}

/** LAN / loopback addresses (vs. a remote URL such as a tunnel). */
export function isLocalEndpoint(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const h = new URL(url).hostname.replace(/^\[|\]$/g, "");
    return (
      h === "localhost" ||
      h.endsWith(".local") ||
      h.endsWith(".lan") ||
      h.endsWith(".home.arpa") ||
      /^127\./.test(h) ||
      /^10\./.test(h) ||
      /^192\.168\./.test(h) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
      /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h) || // CGNAT / Tailscale
      h === "::1" ||
      /^f[cd][0-9a-f]{2}:/i.test(h) ||
      /^fe80:/i.test(h)
    );
  } catch {
    return false;
  }
}

export function statusText(): string {
  if (awayFor()) return "Updating…";
  switch (state.conn.state) {
    case "connected":
      return "Connected";
    case "connecting":
      return "Connecting…";
    case "offline":
      return "Offline";
    default:
      return "Disconnected";
  }
}

/** The colour of the connection's mark. (Away for an update is no trouble, and has not the colour of it.) */
export const connMark = () => (awayFor() ? "connecting" : state.conn.state);

/**
 * How this connection is protected:
 *  - "e2e": the app's own end-to-end encryption to the pinned server key;
 *  - "plain-local" / "plain-remote": the app without E2EE (an old pairing);
 *  - "browser": a browser session (HTTPS at best).
 */
export function security(): "e2e" | "plain-local" | "plain-remote" | "browser" | null {
  if (state.conn.state !== "connected") return null;
  // A browser at /web/ is end-to-end encrypted like the apps.
  if (state.conn.encrypted) return "e2e";
  if (backend.kind === "browser") return "browser";
  return isLocalEndpoint(state.conn.endpoint) ? "plain-local" : "plain-remote";
}
