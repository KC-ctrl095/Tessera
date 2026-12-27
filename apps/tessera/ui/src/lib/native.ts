// Optional native commands of the Tauri shell. Each is feature-detected: in a
// browser, or a shell that doesn't have the command yet, calls resolve to
// `null` instead of throwing.
import type { AppState, AppStep } from "./updateView";
import { isTauri, isTauriMobile } from "./util";

const missing = new Set<string>();

function isMissing(e: unknown): boolean {
  const m = String((e as { message?: string })?.message ?? e).toLowerCase();
  return m.includes("not found") || m.includes("unknown command") || m.includes("not allowed") || m.includes("no such command");
}

/** Run a Tauri command; `null` when there is no such command here. Other errors throw. */
export async function native<T>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  if (!isTauri || missing.has(cmd)) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    if (isMissing(e)) {
      missing.add(cmd);
      return null;
    }
    throw e;
  }
}

/** The desktop app (it can run a local server); not phones or browsers. */
export const isDesktopApp = isTauri && !isTauriMobile;
/** Native Android app, not an Android browser or the iOS app. */
export const isAndroidApp = isTauri && /Android/i.test(navigator.userAgent);

/** Native capability and this device's saved background choice. Linux blur
 * is supplied by the compositor, not by capturing other applications. */
export interface WindowEffects {
  seeThrough: boolean;
  on: boolean;
}
export const windowEffects = () => native<WindowEffects>("window_effects");
export const setSeeThrough = (on: boolean) => native<WindowEffects>("set_see_through", { on });
/** The page's theme, for what shows where the page isn't yet while the window grows. */
export const pageGround = (light: boolean) => native<null>("page_ground", { light });

export interface LocalServerInfo {
  /** The `tessera` CLI is installed. */
  available: boolean;
  running: boolean;
  url: string | null;
  /** Already saved in the app. */
  saved: boolean;
}

export const localServerDetect = () => native<LocalServerInfo>("local_server_detect");
/** Start (or install as a login service) the local server and connect; resolves to the server id. */
export const localServerStart = (autostart: boolean, attempt?: number) =>
  native<string>("local_server_start", { autostart, attempt });
/**
 * Stop waiting for the `localServerStart` begun at `attempt` (and any before
 * it); what it started carries on.
 */
export const localServerCancel = (attempt?: number) => native<null>("local_server_cancel", { attempt });


/**
 * Why the server on this computer didn't start again when the app opened
 * (Windows desktop app): `null` once it did, or when there was nothing to start.
 */
export const localServerRecovery = () => native<string | null>("local_server_recovery");
/** Try starting it again; rejects with why it still didn't. */
export const localServerResume = () => native<null>("local_server_resume");
/** Follow `localServerRecovery` as it changes. */
export async function onLocalServerRecovery(cb: (why: string | null) => void): Promise<() => void> {
  if (!isTauri) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  return listen<string | null>("tessera://local-server-recovery", (e) => cb(typeof e.payload === "string" ? e.payload : null));
}
/** Restart the server on this computer (desktop only), e.g. after changing where it listens. */
export const localServerRestart = () => native<null>("local_server_restart");

/** "Keep Tessera running": the server on this computer starts when the user signs in (`tessera service`). */
export interface KeepRunningInfo {
  /** This computer can run it that way (Windows; Linux with systemd). */
  supported: boolean;
  /** It starts at sign-in. */
  installed: boolean;
  running: boolean;
  /** A Linux system service: only root changes it. */
  system: boolean;
}
export const localServerKeepRunning = () => native<KeepRunningInfo>("local_server_keep_running");
/** Turn it on or off; the server restarts once (chats carry on) and the app reconnects. */
export const localServerSetKeepRunning = (on: boolean) => native<KeepRunningInfo>("local_server_set_keep_running", { on });

/** This app's version and how it takes a new one (updates.ts); null in a browser and in apps from before updates. Asked once: it can't change while the app runs. */
let updateState: Promise<AppState | null> | undefined;
export const appUpdateState = () => (updateState ??= native<AppState>("app_update_state"));
/** How far this app is with it. */
export async function onAppUpdate(cb: (step: AppStep) => void) {
  const { listen } = await import("@tauri-apps/api/event");
  return listen<AppStep>("tessera://app-update", (e) => cb(e.payload));
}

/** Tell the shell the app is in front again: it checks the socket at once and reconnects if stale. */
export function appResumed() {
  void native("app_resumed").catch(() => {});
}

/** What the user chose (camelCase, as the shell sends it). Previews are off by default. */
export interface NotificationSettings {
  enabled: boolean;
  approvals: boolean;
  finished: boolean;
  subagents: boolean;
  jobs: boolean;
  errors: boolean;
  /** Put message text in notifications (off: generic text only). */
  previews: boolean;
  keepAlive: "while_busy" | "always" | "off";
  /** Quiet hours: notifications arrive silently from `quietFrom` to `quietTo` ("22:00"). */
  quiet: boolean;
  quietFrom: string;
  quietTo: string;
}

/** Settings plus what the platform says. */
export interface NotificationsState extends NotificationSettings {
  permission: "granted" | "denied" | "prompt";
  /** Android: battery optimisation still applies to the app; null elsewhere. */
  batteryOptimized: boolean | null;
  /** The keep-alive setting does something here (Android). */
  keepAliveAvailable: boolean;
}

export const notificationsGet = () => native<NotificationsState>("notifications_get");
export const notificationsSet = (settings: NotificationSettings) => native<NotificationsState>("notifications_set", { settings });
export const notificationsRequestPermission = () => native<NotificationsState>("notifications_request_permission");
export const notificationsTest = () => native<NotificationsState>("notifications_test");
export const notificationsOpenSettings = () => native<null>("notifications_open_settings");
