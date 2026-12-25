// Covering parts of the app while an overlay is open (a figure's full view, the
// voice view). Several overlays can cover the same element: it stays inert until
// the last of them lets it go, and an element made inert by something else is
// never touched. One rule for focus going back when an overlay or the thing that
// had the keyboard goes away.
import { isDesktopApp } from "./native";

const claims = new WeakMap<HTMLElement, number>();

/** Make `els` inert until the returned function is called (once). */
export function claimInert(els: HTMLElement[]): () => void {
  // Inert already and not by an overlay: not ours to change, now or later.
  const ours = els.filter((el) => claims.has(el) || !el.inert);
  for (const el of ours) {
    claims.set(el, (claims.get(el) ?? 0) + 1);
    el.inert = true;
  }
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    for (const el of ours) {
      const n = (claims.get(el) ?? 1) - 1;
      if (n > 0) claims.set(el, n);
      else {
        claims.delete(el);
        el.inert = false;
      }
    }
  };
}

/**
 * Something fills the window (a photo, an enlarged visual) until the returned function is called: what is told at the
 * edge keeps clear of its buttons, and in the Linux desktop app, which paints the app's scrollbars over anything above
 * them, those are gone.
 */
export function fillsWindow(): () => void {
  const root = document.documentElement, classes = isDesktopApp && /Linux/.test(navigator.userAgent) ? ["has-viewer", "viewer-open"] : ["has-viewer"];
  root.classList.add(...classes);
  return () => root.classList.remove(...classes);
}

/**
 * Give the keyboard back to `to` only if it is still where `from` left it: in
 * `from` (going away) or nowhere. Never take it from where the user moved it.
 */
export function returnFocus(from: Element | null, to: HTMLElement | null | undefined) {
  const at = document.activeElement;
  if (!to?.isConnected || !(at === null || at === document.body || (!!from && from.contains(at)))) return;
  to.focus({ preventScroll: true });
}
