// Web addresses a person types or a board holds: how they are completed, and which a board may
// show. Loads with the things that use it (web views, slash commands), not on the first screen.
import { state } from "./store";

/** Origins a web page board must never be: the app itself and the server it talks to. */
function ownOrigins(): Set<string> {
  const out = new Set<string>([location.origin]);
  const add = (u: string | null | undefined) => {
    try {
      if (u) out.add(new URL(u).origin);
    } catch {
      /* not a URL */
    }
  };
  add(state.conn.endpoint);
  for (const s of state.config?.servers ?? []) for (const e of s.endpoints) add(e);
  return out;
}

export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

/** Whether a `url` board may be framed at all (before asking the site). */
export function checkBoardUrl(raw: string): UrlCheck {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "That isn't a web address." };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, reason: `Only web pages (http or https) can be shown here, not ${url.protocol.replace(/:$/, "")} links.` };
  if (ownOrigins().has(url.origin)) return { ok: false, reason: "This address is Tessera itself, so it isn't shown inside a whiteboard." };
  return { ok: true, url };
}

/**
 * What the user typed as an address: a bare host gets a scheme, like a
 * browser's address bar (http for this network — localhost, IP addresses,
 * .local/.lan names — https elsewhere).
 */
export function normalizeUrl(raw: string): string {
  const t = raw.trim();
  if (!t || /^[a-z][a-z0-9+.-]*:\/\//i.test(t) || /^(mailto|data|javascript|file|about):/i.test(t)) return t;
  const host = t.split(/[/?#]/)[0].replace(/:\d+$/, "").toLowerCase();
  const near = host === "localhost" || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || /^\[[0-9a-f:]+\]$/.test(host) || /\.(local|lan|home\.arpa|localhost)$/.test(host);
  return `${near ? "http" : "https"}://${t}`;
}

/** What was typed, if it is an address (https:// added, http:// for local names). */
function asAddress(raw: string): string | undefined {
  const t = raw.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t) || /^(mailto|data|javascript|file|about):/i.test(t)) return t;
  const host = t.split(/[/?#]/)[0].replace(/:\d+$/, "").toLowerCase();
  const near = host === "localhost" || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || /^\[[0-9a-f:]+\]$/.test(host) || /\.(local|lan|home\.arpa|localhost)$/.test(host);
  const looksLikeHost = near || (/^[^\s]+\.[a-z]{2,}$/i.test(host) && !/\s/.test(t)) || /^[^\s/]+:\d+(\/|$)/.test(t);
  return looksLikeHost ? `${near ? "http" : "https"}://${t}` : undefined;
}

/** Where a link in a note can go: a web page, or mail to someone. */
export function linkAddress(raw: string): string | undefined {
  const t = raw.trim(), url = /^[^\s@/:]+@[^\s@/:]+\.[a-z]{2,}$/i.test(t) ? `mailto:${t}` : asAddress(t);
  return url && /^(https?|mailto):/i.test(url) ? url : undefined;
}

/** An address as typed, or words to search for. */
export function toAddress(raw: string): string {
  const t = raw.trim();
  return t && (asAddress(t) ?? `https://duckduckgo.com/?q=${encodeURIComponent(t)}`);
}
