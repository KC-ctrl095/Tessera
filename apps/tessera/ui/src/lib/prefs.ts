// Client-side appearance preferences, applied as CSS custom properties.
import { createEffect, createRoot, createSignal } from "solid-js";
import { createStore } from "solid-js/store";
import type { PermissionMode } from "../proto/PermissionMode";
import { lsGet, lsSet, touchUi } from "./util";
import { isDesktopApp, pageGround, setSeeThrough, windowEffects } from "./native";
import { fileWindowToken } from "./fileWindow";

export type ThemePref = "dark" | "light" | "system";
export type Density = "comfortable" | "compact";

export interface Prefs {
  /** Schema version (for migrating old defaults). */
  v: number;
  theme: ThemePref;
  /** Accent material id (see MATERIALS). */
  accent: string;
  fontSize: number;
  density: Density;
  sidebarCollapsed: boolean;
  /** Its width in px. Absent: the normal one. */
  sidebarWidth?: number;
  /** Grout between tiles, px (0–12). */
  gaps: number;
  /** Dim tiles that don't have focus. */
  dimInactive: boolean;
  /** Permission mode for new chats. */
  defaultPermission: PermissionMode;
  /** Send a voice message as soon as it is transcribed. */
  voiceAutoSend: boolean;
  /** Show the "Try" tips and suggestion chips on new chats. */
  tips: boolean;
  /** Desktop: the tile under the mouse takes the focus (and the keyboard). */
  focusFollowsMouse: boolean;
  /** Dismissed first-run hints. */
  hints: Record<string, boolean>;
  /** Model picker: provider id -> folded (true) or open (false). Absent: folded only when the list is long. */
  modelGroups: Record<string, boolean>;
  /** Where a tap on a file in a chat opens it: a tile here, a window of its own, or this device's app. */
  openFiles: "tile" | "window" | "app";
  /** What an agent does between a message and its answer: not on the page once it is done, one line, or every step. */
  work: "hidden" | "line" | "open";
}

export interface Material {
  id: string;
  name: string;
  /** What it is, for the picker. */
  note: string;
  dark: string;
  light: string;
}

/**
 * Accents are materials of a mosaic. Each has a tone tuned for Nocturne
 * (dark) and a deeper one for Travertine (light) that keeps AA contrast. None may
 * pass for the colour of errors and warnings (--err, --warn): tests/accent.test.mjs.
 */
export const MATERIALS: Material[] = [
  { id: "smalti", name: "Gold", note: "Gold glass", dark: "#D4AF5F", light: "#8A6620" },
  { id: "lapis", name: "Blue", note: "Lapis lazuli", dark: "#8AAFF5", light: "#335DB1" },
  { id: "verdigris", name: "Green", note: "Weathered copper", dark: "#5FB39E", light: "#2C7564" },
  { id: "terracotta", name: "Clay", note: "Fired clay", dark: "#A37B5E", light: "#6B4A38" },
  { id: "porphyry", name: "Plum", note: "Imperial stone", dark: "#B07A9C", light: "#84506F" },
  { id: "marble", name: "Stone", note: "Black and white", dark: "#DDD6CB", light: "#2E2A25" },
];

export const materialOf = (id: string) => MATERIALS.find((m) => m.id === id) ?? MATERIALS[0];

const DEFAULTS: Prefs = {
  v: 6,
  theme: "dark",
  accent: "lapis",
  fontSize: 14,
  density: "comfortable",
  sidebarCollapsed: false,
  gaps: 6,
  dimInactive: true,
  defaultPermission: "default",
  voiceAutoSend: false,
  tips: true,
  focusFollowsMouse: true,
  hints: {},
  modelGroups: {},
  openFiles: "tile",
  work: "line",
};

function load(): Prefs {
  const saved = lsGet<Partial<Prefs> & Record<string, unknown>>("tessera.prefs", {});
  const p: Prefs = { ...DEFAULTS, ...saved, hints: { ...(saved.hints ?? {}) }, modelGroups: { ...(saved.modelGroups ?? {}) } };
  delete (p as unknown as Record<string, unknown>).borderWidth;
  delete (p as unknown as Record<string, unknown>).animatedBorder;
  if (!saved.v || saved.v < 3) {
    // Tesserae: colour accents became materials, tiles sit in 6px of grout,
    // and the base size is 14px. Keep the user's other choices.
    p.accent = DEFAULTS.accent;
    p.gaps = DEFAULTS.gaps;
    if (!saved.fontSize || saved.fontSize === 15) p.fontSize = DEFAULTS.fontSize;
    p.v = 3;
  }
  // v4 (the glass looks) turned the default gold into "From background", which followed a wallpaper.
  // There are no wallpapers now: that choice is gold again, and the background setting is gone.
  // A colour chosen on purpose stays.
  if (p.v < 5) {
    if (p.accent === "wall") p.accent = "smalti";
    delete (p as unknown as Record<string, unknown>).background;
    p.v = 5;
  }
  // v5 persisted its gold default even when Appearance was never opened.
  // Move it once. Other colours, and later choices of Gold, are preserved.
  if (p.v < 6) {
    if (p.accent === "smalti") p.accent = DEFAULTS.accent;
    p.v = 6;
  }
  if (typeof p.accent !== "string" || !MATERIALS.some((m) => m.id === p.accent)) p.accent = DEFAULTS.accent;
  // Dismissing the "Try" card used to be a hint; it now turns tips off.
  if (saved.tips === undefined && saved.hints?.try) p.tips = false;
  p.fontSize = Math.min(22, Math.max(12, Number(p.fontSize) || DEFAULTS.fontSize));
  p.gaps = Math.min(12, Math.max(0, Number(p.gaps) || 0));
  if (!["tile", "window", "app"].includes(p.openFiles)) p.openFiles = DEFAULTS.openFiles;
  if (!["hidden", "line", "open"].includes(p.work)) p.work = DEFAULTS.work;
  return p;
}

export const [prefs, setPrefs] = createStore<Prefs>(load());

// The glass looks' See through left a desktop app's window transparent until it was switched off
// in Appearance, which no longer offers it: switch it off once, after first paint. Elsewhere (no
// such native command) this does nothing.
// A file's own window is not the main app and leaves the window alone.
if (isDesktopApp && !fileWindowToken()) {
  requestAnimationFrame(() => setTimeout(function opaqueWindow() {
    void windowEffects().then((w) => (w?.on ? setSeeThrough(false) : null)).catch(() => {});
  }, 0));
}

const systemLight = matchMedia("(prefers-color-scheme: light)");
const [sysLight, setSysLight] = createSignal(systemLight.matches);
systemLight.addEventListener("change", (e) => setSysLight(e.matches));

export const resolvedTheme = () => (prefs.theme === "system" ? (sysLight() ? "light" : "dark") : prefs.theme);

type RGB = [number, number, number];

function hexToRgb(hex: string): RGB {
  let h = hex.replace("#", "").trim();
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  const n = parseInt(h.slice(0, 6), 16);
  if (!Number.isFinite(n)) return [212, 175, 95];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const mix = (a: RGB, b: RGB, t: number) => a.map((v, i) => Math.round(v + (b[i] - v) * t)) as RGB;

function luminance([r, g, b]: RGB) {
  const f = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

// Touch devices never show keyboard hints (see `touchUi`); CSS keys off this.
const coarse = matchMedia("(pointer: coarse)");
const applyTouch = () => document.documentElement.toggleAttribute("data-touch", touchUi());
applyTouch();
coarse.addEventListener("change", applyTouch);

// The ring is for the person who moves with the keyboard. A tapped control keeps the focus, and any key that
// reaches the page later (the volume key of a screenshot, the back gesture, Shift) would make that a keyboard's
// focus, with a box around it: after a tap only a key that moves brings the ring back (base.css).
const pointing = (on: boolean) => document.documentElement.toggleAttribute("data-pointer", on);
addEventListener("pointerdown", () => pointing(true), true);
addEventListener("keydown", (e) => { if (/^(Tab|Arrow|Home|End|Page)/.test(e.key)) pointing(false); }, true);

// Hairlines in whole device pixels (`--hair`, tokens.css): on a screen that scales by a fraction
// (2.625 on many phones, 1.25 on Windows at 125 %) a 1 px line covers 2.6 or 1.25 pixels and blurs
// at one edge. Borders are already rounded down this way; drawn lines (box-shadow) follow here.
const applyHair = () => {
  const d = window.devicePixelRatio || 1;
  const hair = d > 1 && d % 1 ? Math.floor(d) / d : 1;
  document.documentElement.style.setProperty("--hair", `${+hair.toFixed(4)}px`);
  // A window moved to another screen, or zoomed: once per change of scale.
  matchMedia(`(resolution: ${d}dppx)`).addEventListener("change", applyHair, { once: true });
};
applyHair();

/** From text size Large on a list's row is as tall as what it says (layout.css): not where a compact list has one line for it, with a mouse. */
export const tallRows = () => prefs.fontSize > 15 && (prefs.density !== "compact" || coarse.matches);

/** What the shell takes the page's ground for: it starts with the dark one. */
let lightGround = false;
createRoot(() => {
  createEffect(() => {
    const root = document.documentElement;
    const theme = resolvedTheme();
    const light = theme === "light";
    root.dataset.theme = theme;
    root.dataset.density = prefs.density;
    const m = materialOf(prefs.accent);
    const rgb = hexToRgb(light ? m.light : m.dark);
    // Text in the accent: a touch brighter on stone, a touch deeper on travertine.
    const text = light ? mix(rgb, [0, 0, 0], 0.08) : mix(rgb, [255, 255, 255], 0.1);
    // The ink that reads better on the button: the two inks tie at a luminance of 0.19.
    const ink = luminance(rgb) > 0.19 ? "#101722" : "#FFFFFF";
    root.style.setProperty("--accent", `rgb(${rgb.join(",")})`);
    root.style.setProperty("--accent-rgb", rgb.join(","));
    root.style.setProperty("--accent-text", `rgb(${text.join(",")})`);
    root.style.setProperty("--accent-fg", ink);
    root.style.setProperty("--fs", `${prefs.fontSize}px`);
    root.toggleAttribute("data-large-text", prefs.fontSize > 17);
    root.toggleAttribute("data-tall-rows", tallRows());
    root.style.setProperty("--tile-gap", `${prefs.gaps}px`);
    root.dataset.dim = prefs.dimInactive ? "1" : "0";
    const meta = document.querySelector('meta[name="theme-color"]');
    meta?.setAttribute("content", light ? "#E6EBF2" : "#0C0E12");
    if (isDesktopApp && light !== lightGround) void pageGround((lightGround = light)).catch(() => {});
    lsSet("tessera.prefs", { ...prefs, hints: { ...prefs.hints }, modelGroups: { ...prefs.modelGroups } });
  });
});

export const hintSeen = (k: string) => !!prefs.hints[k];
export const dismissHint = (k: string) => setPrefs("hints", k, true);
