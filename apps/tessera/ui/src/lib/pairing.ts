// Reading a pairing link, naming this device and following a local server's start: what the
// connection and first setup screens do (Onboarding, Setup). It loads with them, not on the
// app's first screen.
import { deviceReport, friendlyModel, uaModel } from "./devices";
import { isDesktopApp } from "./native";
import { isTauri, isTauriMobile } from "./util";
/** What a `tessera://pair?…` link holds (crates/proto `PairLink`). */
export interface PairLinkInfo {
  name: string;
  urls: string[];
  headers: Record<string, string>;
  code: string;
  /** The server key's fingerprint, grouped in fours ("3f9a 1c2b …"). */
  fingerprint?: string;
}

/** Read a pairing link the way the Rust side does; a message when it isn't a usable one. */
export function parsePairLink(link: string): PairLinkInfo | string {
  const m = /^tessera:\/\/pair\?(.*)$/s.exec(link.trim());
  if (!m) return "That isn't a Tessera pairing link. It starts with tessera://pair?";
  const out: PairLinkInfo = { name: "", urls: [], headers: {}, code: "" };
  for (const [k, v] of new URLSearchParams(m[1])) {
    if (k === "v" && v !== "1") return "This pairing link needs a newer Tessera app.";
    if (k === "n") out.name = v;
    else if (k === "u") out.urls.push(v);
    else if (k === "h") {
      const i = v.indexOf(":");
      if (i < 1) return "The pairing link is incomplete (a header is cut off). Copy it again.";
      out.headers[v.slice(0, i).trim()] = v.slice(i + 1).trim();
    } else if (k === "c") out.code = v;
    else if (k === "f") out.fingerprint = (v.match(/[0-9a-f]/gi) ?? []).join("").replace(/(.{4})(?=.)/g, "$1 ");
  }
  if (!out.urls.length || !out.urls.every((u) => /^https?:\/\//.test(u))) return "The pairing link has no server address. Copy it again.";
  if (out.code.replace(/\D/g, "").length !== 8) return "The pairing link has no pairing code. Copy all of it again.";
  return out;
}

/** A step of `localServerStart` while it runs. */
export interface LocalServerStep {
  stage: string;
  message: string;
}

/** Follow the steps of `localServerStart`; the result stops following. */
export async function onLocalServerStep(cb: (step: LocalServerStep) => void): Promise<() => void> {
  if (!isTauri) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  return listen<LocalServerStep>("tessera://local-server-progress", (e) => {
    const p = e.payload;
    if (p && typeof p.message === "string") cb({ stage: String(p.stage ?? ""), message: p.message });
  });
}

/** What kind of device this is, from the user agent (`suggestedName` knows better). */
export function defaultDeviceName(): string {
  const ua = navigator.userAgent;
  // Not "tablet" without "Mobile": an unfolded foldable phone says the same.
  if (/Android/i.test(ua)) return /Mobile/i.test(ua) ? "Android phone" : "Android device";
  if (/iPhone|iPad/i.test(ua)) return "iOS device";
  const browser = /Firefox\//.test(ua) ? "Firefox" : /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /Windows/i.test(ua) ? "Windows" : /Mac OS/i.test(ua) ? "macOS" : /Linux/i.test(ua) ? "Linux" : "";
  if (isTauri) return os ? `${os} desktop` : "Desktop";
  return os ? `${browser} on ${os}` : browser;
}

/** A computer's own name, unless it is one Windows made up ("DESKTOP-EXAMPLE"). */
export function computerNameFromHost(host: string | null | undefined): string | null {
  const h = (host ?? "").trim();
  if (!h) return null;
  if (/^DESKTOP-[A-Z0-9]{5,}$/i.test(h)) return "Windows PC";
  if (/^LAPTOP-[A-Z0-9]{5,}$/i.test(h)) return "Windows laptop";
  return h;
}

/**
 * The name to suggest when pairing this device: the phone's model ("Galaxy
 * Z Fold"), the computer's name ("Desktop"), else what kind of device it is.
 * Never guessed from the screen's size (an unfolded foldable is no tablet).
 */
export async function suggestedName(fallback: string): Promise<string> {
  const r = await deviceReport();
  if (isTauriMobile || /Android/i.test(navigator.userAgent)) {
    return friendlyModel(r?.manufacturer, r?.model) ?? friendlyModel(null, uaModel()) ?? fallback;
  }
  if (isDesktopApp) return computerNameFromHost(r?.host) ?? fallback;
  return fallback;
}
