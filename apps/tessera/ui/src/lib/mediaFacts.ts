// What is said about a file in the chat, in a few numbers: how long, how big,
// how far it is, how long it still takes.
import type { DownloadState } from "./files";
import { humanBytes } from "./images";

/** 0:42, 12:05, 1:02:09; unknown: –:––. */
export function clock(s: number): string {
  if (!Number.isFinite(s) || s < 0) return "–:––";
  const t = Math.floor(s), h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60;
  return `${h ? `${h}:${String(m).padStart(2, "0")}` : m}:${String(t % 60).padStart(2, "0")}`;
}

/** "12 of 48 MB": both in the unit of the whole. */
export function partOf(have: number, size: number): string {
  const whole = humanBytes(size), unit = whole.split(" ")[1];
  const k = { B: 1, KB: 1 << 10, MB: 1 << 20, GB: 1 << 30 }[unit] ?? 1, v = Math.min(have, size) / k;
  return `${size / k < 10 && k > 1 ? v.toFixed(1) : Math.floor(v)} of ${whole}`;
}

/** What still takes a while says how long: "40 s left", "3 min left". */
export function timeLeft(d: { received: number; size: number; since?: { at: number; have: number } }, now = Date.now()): string | undefined {
  const ran = d.since ? now - d.since.at : 0, got = d.since ? d.received - d.since.have : 0;
  if (ran < 2000 || got <= 0) return;
  const s = ((d.size - d.received) / got) * (ran / 1000);
  if (s < 10) return;
  return s < 90 ? `${Math.ceil(s / 10) * 10} s left` : s < 5400 ? `${Math.round(s / 60)} min left` : `${Math.round(s / 3600)} h left`;
}

/** All of it is here and goes into its place: too late to stop. */
export const finishing = (d?: DownloadState) => d?.phase === "downloading" && d.size > 0 && d.received >= d.size;

/** The line while a file is being saved. */
export const savingLine = (d: DownloadState) => finishing(d) ? "Finishing" : [d.waiting ? "Offline" : undefined, partOf(d.received, d.size), d.waiting ? undefined : timeLeft(d)].filter(Boolean).join(" · ");

/** "0:42 · 1920 × 1080 · 18 MB" */
export const factsLine = (f: { seconds?: number; width?: number; height?: number; size: number }) =>
  [f.seconds ? clock(f.seconds) : undefined, f.width && f.height ? `${f.width} × ${f.height}` : undefined, f.size ? humanBytes(f.size) : undefined].filter(Boolean).join(" · ");
