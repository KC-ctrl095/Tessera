// Settings → Devices can pause or revoke a remote machine. Only the desktop
// app on that computer can turn its node on or change what it allows.
import { createSignal } from "solid-js";
import type { DirEntry } from "../proto/DirEntry";
import type { MachineAsk } from "../proto/MachineAsk";
import type { MachineInfo } from "../proto/MachineInfo";
import type { MachinePreset } from "../proto/MachinePreset";
import type { MachineScope } from "../proto/MachineScope";
import type { NodeLogEntry } from "../proto/NodeLogEntry";
import type { NodeStatus } from "../proto/NodeStatus";
import type { StartupChange } from "../proto/StartupChange";
import { native } from "./native";
import { backend } from "./backend";

/** Pause or resume; resuming never gives more than the machine itself allows. */
export const setMachinePaused = (id: string, paused: boolean) => backend.call<MachineInfo>({ method: "set_machine_paused", params: { id, paused } });
/** The machine drops off; it must be turned on again on that computer. */
export const revokeMachine = (id: string) => backend.call<null>({ method: "revoke_machine", params: { id } });

// ── plain words ──────────────────────────────────────────────────────────

export function fmtLimit(secs: number): string {
  if (secs < 60) return `${secs} seconds`;
  if (secs < 3600) return `${Math.round(secs / 60)} min`;
  const h = secs / 3600;
  return `${Number.isInteger(h) ? h : h.toFixed(1)} hour${h === 1 ? "" : "s"}`;
}

/** Short folder name for a summary: `/home/ana/proj` → `~/proj`, `/srv/data/www/site` → `…/www/site`. `home`: that machine's, when known. */
export function shortPath(path: string, home?: string | null): string {
  let p = path;
  if (home && (p === home || p.startsWith(home + "/"))) p = "~" + p.slice(home.length);
  // Otherwise the usual places read as `~`.
  else p = p.replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, "~").replace(/^C:\\Users\\[^\\]+(?=\\|$)/i, "~");
  if (p.length <= 28) return p;
  const parts = p.split("/").filter(Boolean);
  return "…/" + parts.slice(-2).join("/");
}


/** A machine's `os` (e.g. `windows x86_64, shell Git Bash (bash)`), or this computer's when left out. */
export const isWindowsOs = (os?: string): boolean => (os === undefined ? /win/i.test(navigator.platform) : os.startsWith("windows"));

// ── machines in Settings → Devices (lib/devices.ts groups them) ─────────

/** The machine Settings → Devices → Activity opens on (set by "Activity" on a machine in Devices). */
export const [activityFocus, setActivityFocus] = createSignal<string | null>(null);

/** How an action ended, in a word, and its tone. */
export function outcomeInfo(o: string): { label: string; tone: "" | "ok" | "warn" | "err" } {
  switch (o) {
    case "done":
      return { label: "Done", tone: "" };
    case "failed":
      return { label: "Failed", tone: "err" };
    case "refused":
      return { label: "Refused", tone: "err" };
    case "declined":
      return { label: "Declined", tone: "warn" };
    case "stopped":
      return { label: "Stopped", tone: "warn" };
  }
  return { label: o, tone: "" };
}

/** Where to get Tessera on another computer (lib/repo.ts). */
export { INSTALL_COMMAND, INSTALL_COMMAND_WINDOWS, QUICK_START_URL as INSTALL_URL } from "./repo";

/** The one command that pairs another computer and turns it on as a machine. */
export const enableCommand = (link: string) => `tessera node enable '${link.replace(/'/g, "")}'`;

export function osLabel(os: string): string {
  const o = os.toLowerCase();
  if (o.startsWith("linux")) return "Linux";
  if (o.startsWith("mac") || o === "darwin") return "macOS";
  if (o.startsWith("win")) return "Windows";
  return os || "Unknown system";
}

// ── this computer (desktop app; local commands only) ─────────────────────

/** `this_computer_*`: the node here (`tessera node status`), and what the app knows around it. */
export interface ThisComputer {
  /** `null`: the `tessera` program isn't installed here. */
  node: NodeStatus | null;
  /** The server this app uses (its name): turning on without a `tessera connect` login hands it this app's pairing. */
  appServer: string | null;
  /** This app's server runs on this very computer: agents already reach it through their usual tools. */
  serverHere: boolean;
}

/** `null`: not the desktop app, or a shell without these commands (an older app). */
export const nodeStatus = () => native<ThisComputer>("this_computer_status");
export const nodeEnable = (on: boolean) => native<ThisComputer>("this_computer_enable", { on });
export const nodeSetScope = (scope: MachineScope) => native<ThisComputer>("this_computer_scope", { scope });
/** Choose a preset (with its folders), and/or "Ask first", and/or "Web views here". */
export const nodePreset = (preset: MachinePreset | null, folders?: string[], ask?: MachineAsk, webviews?: boolean) =>
  native<ThisComputer>("this_computer_preset", { preset, folders: folders ?? null, ask: ask ?? null, webviews: webviews ?? null });

/** What "Web views here" means, plainly (the same words everywhere). */
/** "Terminal from my devices" (this computer's entry in Settings → Devices), in plain words. */
export const TERMINAL_HELP =
  "Your paired devices (only them, never agents) may open a terminal here: a command line as your account on this computer. Turning it on trusts your Tessera server with this account: this computer takes the server's word for which device asks.";
/** The warning before administrator commands (the same text as the terminal's, `tessera node admin on`). */
export const ADMIN_WARNING =
  "Administrator lets agents run commands on this computer as root (with sudo), outside Tessera's sandbox. Such a command can change anything here: system files, other accounts, installed programs, and Tessera's own settings on this computer. Each one asks you first and shows you the exact command, unless you choose otherwise. Turn it on only for work you want done that way, and off again when you're done.";
/** "Administrator" choices (this computer's entry), in plain words. */
export const ADMIN_CHOICES: { value: "off" | "ask" | "chat"; label: string; help: string; warn?: boolean }[] = [
  { value: "off", label: "Off", help: "Commands that need an administrator (sudo) don't work here." },
  { value: "ask", label: "Ask each time", help: "Agents may run commands here as administrator (root, with sudo), outside the sandbox. Each one waits for your approval, showing the exact command, in every chat." },
  { value: "chat", label: "As the chat says", help: "Administrator commands follow this computer's “Ask first” and each chat's mode: in a YOLO chat they run without asking you.", warn: true },
];
/** Save the password sudo asks for here (checked with sudo; kept on this computer only), or forget it (`null`). */
export const nodeAdminPassword = (password: string | null) => native<ThisComputer>("this_computer_admin_password", { password });
export const WEBVIEWS_HELP = "Chats that may use this computer can open web pages in a browser running here. Those pages can reach this computer's local network and services on localhost.";
/** Who can use this computer: `null` any chat, or these bots' ids. */
export const nodeAccess = (bots: string[] | null) => native<ThisComputer>("this_computer_access", { bots });
/** Rename this computer as a machine (what agents and approvals call it); only here. */
export const nodeName = (name: string) => native<ThisComputer>("this_computer_name", { name });
/** Stop every agent here (what the Stop bar does), or resume after a Stop: only on this computer. */
export const nodeStop = (stopped: boolean) => native<ThisComputer>("this_computer_stop", { stopped });
/** Install Tessera Guard (Windows): Windows asks an administrator, and this waits for the answer. */
export const nodeGuardInstall = () => native<ThisComputer>("this_computer_guard_install");
export const nodeStartupChanges = (limit = 100) => native<StartupChange[]>("this_computer_startup_changes", { limit });
export const nodeRestore = (id: number) => native<StartupChange>("this_computer_restore", { id });
export const nodeService = (on: boolean) => native<ThisComputer>("this_computer_service", { on });
export const nodeLog = (limit = 200) => native<NodeLogEntry[]>("this_computer_log", { limit });
/** Folders on this computer, for the folder picker (not the server's). */
export const localListDir = (path: string) => native<DirEntry[]>("this_computer_list_dir", { path });
export const localHome = () => native<string>("this_computer_home");

export const TIME_LIMITS = [60, 300, 900, 3600] as const;

/** A log line in plain words. */
export function logLine(e: NodeLogEntry): { label: string; tone: "ok" | "warn" | "err" | "info" | ""; action: boolean } {
  switch (e.event) {
    case "done":
      return { label: "Done", tone: "", action: true };
    case "started":
      return { label: "Running", tone: "info", action: true };
    case "failed":
      return { label: "Failed", tone: "err", action: true };
    case "refused":
      return { label: "Refused", tone: "err", action: true };
    case "cancelled":
      return { label: "Stopped", tone: "warn", action: true };
    case "timed_out":
      return { label: "Timed out", tone: "warn", action: true };
    case "enabled":
      return { label: "Turned on", tone: "ok", action: false };
    case "disabled":
      return { label: "Turned off", tone: "", action: false };
    case "scope_changed":
      return { label: "Access changed", tone: "", action: false };
    case "connected":
      return { label: "Connected", tone: "", action: false };
    case "disconnected":
      return { label: "Disconnected", tone: "", action: false };
    case "paused":
      return { label: "Paused", tone: "warn", action: false };
    case "resumed":
      return { label: "Resumed", tone: "", action: false };
    case "revoked":
      return { label: "Revoked", tone: "err", action: false };
    case "startup_changed":
      return { label: "Startup files changed", tone: "warn", action: false };
    case "restored":
      return { label: "Put back", tone: "ok", action: false };
    case "terminal_opened":
      return { label: "Terminal opened", tone: "info", action: false };
    case "terminal_closed":
      return { label: "Terminal closed", tone: "", action: false };
  }
  return { label: String(e.event), tone: "", action: !!e.action };
}

/** One line per action (its latest event: the log is newest first), plus everything else. */
export function compactLog(entries: NodeLogEntry[]): NodeLogEntry[] {
  const seen = new Set<string>();
  return entries.filter((e) => {
    if (!e.call_id) return true;
    if (seen.has(e.call_id)) return false;
    seen.add(e.call_id);
    return true;
  });
}
