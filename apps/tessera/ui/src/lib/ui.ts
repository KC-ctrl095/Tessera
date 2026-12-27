// Global, non-persisted UI state: toasts, dialogs, overlays.
import { batch, createSignal } from "solid-js";
import type { RewindResult } from "../proto/RewindResult";
import type { DirEntry } from "../proto/DirEntry";
import type { Job } from "../proto/Job";
import { RpcError } from "./transport";
import { uid } from "./util";

export type ToastLevel = "info" | "success" | "warning" | "error";
export interface Toast {
  id: string;
  level: ToastLevel;
  title?: string;
  message: string;
  action?: { label: string; run: () => void };
  /** A notification: its two lines, `title` whose it is and `message` what it wants or says, are one each. */
  news?: boolean;
  /** What tapping the toast itself does (an agent's message opens its chat). */
  open?: () => void;
  /** A newer toast with the same key replaces this one instead of piling up. */
  key?: string;
}

// Keep reading choices when switching panes, not after the session is removed
// or the server changes. An id can be used again for a different conversation.
// `stays`: they opened the line of the turn at work. So are the next ones, until they close it.
// `steps`: the steps they opened, or closed where all are open.
const newReading = () => ({ opened: createSignal<ReadonlySet<string>>(new Set()), stays: false, steps: new Map<string, boolean>() });
const reading = new WeakMap<import("./store").SessionState, ReturnType<typeof newReading>>();
export function chatReading(session: import("./store").SessionState) {
  let state = reading.get(session);
  if (!state) reading.set(session, state = newReading());
  return state;
}
/** Whether step `key` is open: as the reader left it, also when they come back from another chat. */
export function stepOpen(session: import("./store").SessionState | undefined, key: () => string, at = false) {
  const left = session && chatReading(session).steps;
  const [open, setOpen] = createSignal(left?.get(key()) ?? at);
  // (A call that is still being written may have no name yet.)
  return [open, (now: boolean) => { if (key()) left?.set(key(), now); setOpen(now); }] as const;
}

const [toasts, setToasts] = createSignal<Toast[]>([]);
export { toasts };

/** At most this many at once: the oldest goes first. */
const MAX_TOASTS = 5;
/** Time left per toast; paused while the pointer or a finger is on one. */
const timers = new Map<string, { left: number; at: number; handle?: ReturnType<typeof setTimeout> }>();
let holds = 0;

function arm(id: string) {
  const t = timers.get(id);
  if (!t || holds > 0) return;
  t.at = Date.now();
  t.handle = setTimeout(() => dismissToast(id), t.left);
}

export function toast(t: Omit<Toast, "id"> & { timeout?: number }): string {
  const id = uid("t");
  // The same message again (or the same key) replaces the old one: no pile of copies.
  const same = (o: Toast) => (t.key ? o.key === t.key : !o.key && o.level === t.level && o.title === t.title && o.message === t.message);
  const { timeout: ms, ...rest } = t;
  setToasts((l) => [...l.filter((o) => !same(o)).slice(-(MAX_TOASTS - 1)), { ...rest, id }]);
  for (const k of [...timers.keys()]) if (!toasts().some((o) => o.id === k)) dropTimer(k);
  // (What can be undone is read, understood and reached for.)
  const timeout = ms ?? (t.action?.label === "Undo" ? 10_000 : t.level === "error" ? 8000 : 4500);
  if (timeout > 0) {
    timers.set(id, { left: timeout, at: Date.now() });
    arm(id);
  }
  return id;
}

function dropTimer(id: string) {
  clearTimeout(timers.get(id)?.handle);
  timers.delete(id);
}

export function dismissToast(id: string) {
  dropTimer(id);
  setToasts((l) => l.filter((t) => t.id !== id));
}

/**
 * The pointer, a finger or the keyboard is on a toast: none of them goes away until it
 * leaves, and then each gets at least a moment more. Calls pair up.
 */
export function holdToasts(on: boolean) {
  const was = holds > 0;
  holds = Math.max(0, holds + (on ? 1 : -1));
  if (was === holds > 0) return;
  const now = Date.now();
  for (const [id, t] of timers) {
    if (holds > 0) {
      clearTimeout(t.handle);
      t.handle = undefined;
      t.left = Math.max(0, t.left - (now - t.at));
    } else {
      t.left = Math.max(t.left, 1500);
      arm(id);
    }
  }
}

/** The top bar's free middle, where toasts show when there is one (TopBar sets it). */
const [toastSlot, setToastSlot] = createSignal<HTMLElement | null>(null);
export { toastSlot, setToastSlot };

/** How many web views show their page now. */
const [pagesShown, setPagesShown] = createSignal(0);
export { pagesShown, setPagesShown };

export function errorMessage(e: unknown): string {
  if (e instanceof RpcError) return e.message;
  if (e instanceof Error) return e.message;
  return String(e);
}

export function toastError(e: unknown, title?: string) {
  console.warn(title ?? "error", e);
  toast({ level: "error", title, message: errorMessage(e) });
}

// ── Dialogs ──────────────────────────────────────────────────────────────

export interface ConfirmSpec {
  kind: "confirm";
  title: string;
  body?: string;
  confirmLabel?: string;
  /** The other choice's words (default "Cancel"). */
  cancelLabel?: string;
  danger?: boolean;
  resolve: (ok: boolean) => void;
}
export interface PromptSpec {
  kind: "prompt";
  title: string;
  label?: string;
  value?: string;
  placeholder?: string;
  /** The field takes no more letters than this. */
  maxLength?: number;
  confirmLabel?: string;
  /** A sentence above the field. */
  body?: string;
  /** An empty field is no answer: the button stays off. */
  required?: boolean;
  /** A password: hidden as typed, never filled in or kept by the browser. */
  secret?: boolean;
  resolve: (v: string | null) => void;
}
export type DialogSpec = ConfirmSpec | PromptSpec;

const [dialog, setDialog] = createSignal<DialogSpec | null>(null);
export { dialog, setDialog };

export function confirmDialog(o: Omit<ConfirmSpec, "kind" | "resolve">): Promise<boolean> {
  return new Promise((resolve) => setDialog({ ...o, kind: "confirm", resolve }));
}

export function promptDialog(o: Omit<PromptSpec, "kind" | "resolve">): Promise<string | null> {
  return new Promise((resolve) => setDialog({ ...o, kind: "prompt", resolve }));
}

// ── Overlays ─────────────────────────────────────────────────────────────

/**
 * Settings' sections, their pages, and Help & tour. Older names (links in guides and the
 * palette, other versions of the app) still work: Settings.tsx sends each to its new home, and
 * bots, scheduled tasks and archived chats (no longer in Settings) to theirs (App.tsx).
 */
export type SettingsTab =
  | "appearance"
  | "notifications"
  | "models"
  | "usage"
  | "safety"
  | "secrets"
  | "commands"
  | "memory"
  | "web"
  | "devices"
  | "activity"
  | "connection"
  | "updates"
  | "help"
  // Older names.
  | "general"
  | "providers"
  | "voice"
  | "search"
  | "skills"
  | "security"
  | "terminal"
  | "machines"
  | "thiscomputer"
  | "servers"
  | "bots"
  | "jobs"
  | "archived";
/** Older names whose home is outside Settings now (App.tsx takes them there). */
export const SETTINGS_ELSEWHERE: SettingsTab[] = ["bots", "jobs", "archived"];
export const [settingsTab, setSettingsTab] = createSignal<SettingsTab | null>(null);
/** Connecting an AI: on a first run, and from the empty chat or Help while there is none. */
export const [setupOpen, setSetupOpen] = createSignal(false);
export const openSetup = () => setSetupOpen(true);
/** The phone's Mosaic overview (all tiles of the current mosaic as cards). */
export const [overviewOpen, setOverviewOpen] = createSignal(false);
/** Settings was opened at no particular section: a phone shows its list of sections first (Settings.tsx). */
export const [settingsAtList, setSettingsAtList] = createSignal(false);
export interface SettingsTarget {
  tab: Exclude<SettingsTab, "jobs" | "archived">;
  id: string;
}
export const [settingsTarget, setSettingsTarget] = createSignal<(SettingsTarget & { fromSettings: boolean }) | null>(null);
/** Open Settings, one of its sections, or a specific row (including a row in the bot editor). */
export const openSettings = (tab?: SettingsTab | SettingsTarget) => batch(() => {
  const target = typeof tab === "object" ? tab : null;
  const from = settingsTab();
  setSettingsTarget(target && { ...target, fromSettings: !!from && !SETTINGS_ELSEWHERE.includes(from) });
  setSettingsAtList(!tab);
  if (target) {
    if (!from || SETTINGS_ELSEWHERE.includes(from)) setSettingsTab("appearance");
  } else setSettingsTab((tab as SettingsTab | undefined) ?? "appearance");
});

export const [paletteOpen, setPaletteOpen] = createSignal(false);
export const [drawerOpen, setDrawerOpen] = createSignal(false);
/** The drawer's search: what stands in it, and what it opens with when Back leads there again. `first`: Back has led to it, and leads out of the app from there. */
export const drawerSearch = { now: "", next: "", first: false };
/** "Add a server" dialog; `repair` re-pairs an existing server (replacing it on success). */
export const [addServerOpen, setAddServerOpen] = createSignal<false | { repair?: string }>(false);
export const [cheatsheetOpen, setCheatsheetOpen] = createSignal(false);
/** The connection has been down for longer than a blink (lib/app.ts): said in the bar, and under a message that waits. */
export const [offlineLate, setOfflineLate] = createSignal(false);
/** The coach marks were started (components/Tour.tsx): the app loads and shows them from then on. */
export const [tourStarted, setTourStarted] = createSignal(false);

/** A scheduled task's form (New → More → Scheduled task): `job` null makes a new one. `look`: how it went and what comes next, the form behind Edit. */
export const [jobEditor, setJobEditor] = createSignal<{ job: Job | null } | null>(null);
export const openJobEditor = (job: Job | null = null) => setJobEditor({ job });
/** The archived chats, a list of their own (the line under the sidebar's chats). */
export const [archivedOpen, setArchivedOpen] = createSignal(false);

/** Bot editor: `id` null creates a new bot. */
export const [botEditor, setBotEditor] = createSignal<{ id: string | null; target?: string } | null>(null);
export const openBotEditor = (id: string | null = null) => setBotEditor({ id });

/** New-channel dialog, optionally preselecting members (bot ids). */
export const [channelEditor, setChannelEditor] = createSignal<{ members: string[] } | null>(null);
export const openChannelEditor = (members: string[] = []) => setChannelEditor({ members });

/** Where the folder picker looks: the server (default), or this device (Settings → Devices → This computer). */
export interface DirSource {
  list: (path: string) => Promise<DirEntry[] | null>;
  home?: string;
  /** Makes a folder here; a source without it (This computer, for now) has no "New folder". */
  create?: (parent: string, name: string) => Promise<DirEntry>;
}
export interface DirBrowserSpec {
  start: string;
  title?: string;
  source?: DirSource;
  resolve: (path: string | null) => void;
}
export const [dirBrowser, setDirBrowser] = createSignal<DirBrowserSpec | null>(null);
export function browseDir(start: string, title?: string, source?: DirSource): Promise<string | null> {
  return new Promise((resolve) => setDirBrowser({ start, title, source, resolve }));
}

/** The rewind dialog: back to just before the user message at `seq` (its text returns to `paneId`'s composer). */
export interface RewindSpec {
  /** A changed message is about to go: only what becomes of the files changed since is asked (`look` has them). */
  look?: RewindResult;
  answer?: (files?: boolean) => void;
  sessionId: string;
  seq: number;
  paneId: string | null;
}
export const [rewindDialog, setRewindDialog] = createSignal<RewindSpec | null>(null);

/** A transient highlight request: scroll the pane's transcript to `seq`. `find`: to these words, in what a step printed. */
export const [jumpTarget, setJumpTarget] = createSignal<{ paneId: string; sessionId: string; seq: number; find?: string } | null>(null);
