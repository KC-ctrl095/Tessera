// What Settings → Updates says, worked out from what is known: the server's status, this app's own part, and
// what was pressed. No state and no DOM here, so every case can be checked by itself (tests/update-view.test.mjs).
import type { ComputerUpdate } from "../proto/ComputerUpdate";
import type { ReleaseInfo } from "../proto/ReleaseInfo";
import type { UpdateStatus } from "../proto/UpdateStatus";

/** How this app takes a new version (`app_update_state`, the native side). */
export interface AppState {
  version: string;
  platform: string;
  way: "itself" | "setup" | "system" | "none";
  /** The one setup replaces the server on this computer too. */
  brings_server: boolean;
  why?: string | null;
  /** One is under way: the page was loaded anew meanwhile. */
  running?: AppStep | null;
  /** Why the one before this start of the app didn't stay. */
  failed?: string | null;
}
/** What this app is doing about it. */
export interface AppStep {
  stage: "downloading" | "installing" | "restarting";
  percent?: number | null;
}
/** A press on Update, kept over a reload: what comes back as the new version goes on where it stopped. */
export interface Plan {
  version: string;
  server: string | null;
  /** The last sign of progress (this device's clock). */
  at: number;
  /** This app is part of it, after the server. */
  app: boolean;
  /** Its turn has come: opened again as the version before, it doesn't try once more by itself. */
  started?: boolean;
  /** One setup brings app and server: the other computers are still to be told. */
  computers?: boolean;
  /** The page opens again afterwards. */
  page?: boolean;
  /** The last outcome the server told before the press: only a newer one is about this press. */
  before?: number;
}
export interface Known {
  status: UpdateStatus | null;
  app: AppState | null;
  appStep: AppStep | null;
  plan: Plan | null;
  /** Pressed, and no answer yet. */
  asked: boolean;
  /** A web browser: it shows everything, and the server installs nothing on its word. */
  guest?: boolean;
  /** The version the server is away for. */
  away?: string;
  /** Away for longer than an update takes. */
  late?: boolean;
  /** The version this device has just been brought to. */
  done?: string;
  /** What went wrong here, not told by the server. */
  wrong: { app: boolean; text: string } | null;
  now: number;
}

const parts = (v: string) => v.split(/[.+-]/).slice(0, 3).map((n) => parseInt(n, 10) || 0);
/** `a` is a later version than `b`. */
export function newer(a: string, b: string): boolean {
  const x = parts(a), y = parts(b);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

/** There is a newer build of this app. */
export const appBehind = (app: AppState | null, latest?: ReleaseInfo) =>
  !!app && !!latest && newer(latest.version, app.version) && latest.sizes[app.platform] !== undefined;

export interface Reach {
  server: boolean;
  /** This app comes too: after the server, or by itself. */
  app: boolean;
  /** The one setup is for both. */
  both: boolean;
}
/** What one press on Update brings to the new version; null: nothing it could do. */
export function reach(status: UpdateStatus | null, app: AppState | null): Reach | null {
  if (!status?.latest) return null;
  const behind = appBehind(app, status.latest) && app!.way !== "none";
  const both = behind && app!.way === "setup" && app!.brings_server;
  if (status.available && !both && status.way.type !== "itself") return null;
  const r = { server: status.available && !both, app: behind, both };
  return r.server || r.app ? r : null;
}

export type Face =
  | "current" | "unknown" | "ready" | "by_hand" | "running" | "late" | "failed" | "done";
export interface View {
  face: Face;
  title: string;
  /** Under the title: when it looked, the day and size, what is happening, or what went wrong. */
  line: string;
  /** While it runs: how far (undefined: there is no number for it). */
  percent?: number;
  /** The version whose news are shown. */
  release?: ReleaseInfo;
  /** What Update would do. */
  press?: Reach;
  /** It is this app that couldn't: its words may send the person to the release page. */
  ofApp?: boolean;
  /** It is ready, but not from here. */
  elsewhere?: boolean;
}

export function view(k: Known): View {
  const { status: s, plan } = k;
  const latest = s?.latest;
  const version = k.away ?? s?.step?.version ?? plan?.version ?? latest?.version ?? "";
  const release = latest?.version === version ? latest : undefined;
  const busy = k.asked || !!s?.step || !!k.away || !!k.appStep;
  if (k.late)
    return { face: "late", title: `${version} is taking longer than usual`, release,
      line: "If it can't start, the version before is back within five minutes. If nothing changes after that, restart the computer Tessera runs on. Your chats are kept there." };
  if (busy) return { face: "running", title: `Updating to ${version}`, release, ...doing(k, version) };

  const current = s?.current ?? "";
  const can = reach(s, k.app) ?? undefined;
  const press = k.guest ? undefined : can;
  if (k.wrong)
    return { face: "failed", title: k.wrong.app ? "This app couldn't be updated" : `${version} couldn't be installed`, line: sentence(k.wrong.text), release, press, ofApp: k.wrong.app };
  if (press) {
    const last = s!.last;
    if (last && !last.ok && last.version === latest!.version && press.server)
      return { face: "failed", title: `${last.version} couldn't be installed`, line: sentence(last.message), release: latest, press };
    return { face: "ready", title: `Tessera ${latest!.version} is ready`, line: about(latest, s, k.app, press), release: latest, press };
  }
  if (can) return { face: "ready", title: `Tessera ${latest!.version} is ready`, line: about(latest, s, null), release: latest, elsewhere: true };
  if (s?.available) return { face: "by_hand", title: `Tessera ${latest?.version ?? ""} is ready`, line: about(latest, s, null), release: latest };

  if (s?.problem) return { face: "unknown", title: `Tessera ${current}`, line: sentence(s.problem), release };
  if (!latest || !s?.checked_at) return { face: "unknown", title: `Tessera ${current}`, line: "Not checked yet" };
  const looked = `Checked ${ago(s.checked_at, k.now)}`;
  const fresh = s.last?.ok && s.last.version === current && k.now - s.last.at < (s.last.by_itself ? 16 * 3_600_000 : 600_000);
  if (k.done === current || fresh)
    return { face: "done", title: `Updated to ${current}`, line: s.last?.by_itself && fresh ? `Installed by itself at ${time(s.last.at)}` : looked, release: latest.version === current ? latest : undefined };
  return { face: "current", title: `Tessera ${current} is up to date`, line: looked, release: latest.version === current ? latest : undefined };
}

/** What is going on, in the order of one press: the server first, then this app. */
function doing({ status: s, app, appStep, plan, away }: Known, version: string): Pick<View, "line" | "percent"> {
  const again = `Starting again as ${version}…`;
  if (away) return { line: again };
  if (appStep) {
    // After the server it is said whose turn it is.
    const own = !!plan?.app && !plan.computers;
    if (appStep.stage === "downloading") return { line: own ? "Downloading this app…" : "Downloading…", percent: appStep.percent ?? undefined };
    if (app?.way === "setup") return { line: "Tessera closes for a moment and opens again by itself" };
    if (app?.way === "system" && appStep.stage === "installing") return { line: "Installing… If Android asks, say yes." };
    return { line: appStep.stage === "installing" ? "Installing…" : `This app starts again as ${version}…` };
  }
  switch (s?.step?.stage) {
    case "downloading": return { line: "Downloading…", percent: s.step.percent ?? undefined };
    case "waiting": return { line: "Waiting for what is running to finish" };
    case "restarting": return { line: again };
    default: return { line: "Starting…" };
  }
}

/** "24 December · 31 MB": the day it came out, and how much there is to download. */
function about(r: ReleaseInfo | undefined, s: UpdateStatus | null, app: AppState | null, press?: Reach): string {
  if (!r) return "";
  const of = (platform?: string | null) => (platform && r.sizes[platform]) || 0;
  const own = appBehind(app, r) && app!.way !== "none" ? of(app!.platform) : 0;
  const server = s?.available && !(press?.both ?? (app?.way === "setup" && app.brings_server)) ? of(s.platform) : 0;
  const bytes = own + server;
  return [day(r.date), bytes ? `${Math.max(1, Math.round(bytes / 1_000_000))} MB` : ""].filter(Boolean).join(" · ");
}

/** The day a version came out, written as this device writes days. */
export function day(date: string): string {
  const d = new Date(`${date}T12:00:00`);
  return isNaN(+d) ? "" : d.toLocaleDateString(undefined, { day: "numeric", month: "long", year: d.getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
}
const time = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
/** "5 minutes ago", in whole words: this line is read, not scanned. */
export function ago(ms: number, now: number): string {
  const min = Math.max(0, Math.round((now - ms) / 60_000));
  const f = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"} ago`;
  if (min < 1) return "just now";
  if (min < 60) return f(min, "minute");
  if (min < 48 * 60) return f(Math.round(min / 60), "hour");
  return f(Math.round(min / 1440), "day");
}
const sentence = (text: string) => {
  const t = text.trim();
  return t && !/[.!?…]$/.test(t) ? `${t}.` : t;
};

/** Two or three words for the list of sections. */
export function words(k: Known): string {
  const v = view(k);
  switch (v.face) {
    case "running": return "Updating…";
    case "late": return "Taking longer";
    case "failed": return "Not updated";
    case "ready": case "by_hand": return `${v.release?.version ?? ""} is ready`;
    case "unknown": return k.status ? k.status.current : "";
    default: return `${k.status!.current}, up to date`;
  }
}

/** What happens on another computer; nothing when it has the newest. */
export function computerSays(c: ComputerUpdate, next: boolean): string {
  return {
    current: "", ready: next ? "Comes next" : "",
    updating: `Updating…${c.percent != null ? ` ${c.percent}%` : ""}`,
    offline: c.message ? sentence(c.message) : "Not connected",
    by_hand: c.message ? sentence(c.message) : "Has to be updated there",
    failed: c.message ? sentence(c.message) : "The new version didn't start, the one before runs again.",
  }[c.state];
}
