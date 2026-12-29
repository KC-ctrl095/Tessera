// While the keyboard is open, the field in use stays in sight together with what belongs to
// it: its message and its button (the nearest `data-keep` around it).

/** Bring `el` into view, unless it is there already. What is taller than the screen starts at its top. */
export function bringIntoView(el: Element | null | undefined, smooth = false) {
  if (!el) return;
  const tall = el.getBoundingClientRect().height > (window.visualViewport?.height ?? innerHeight);
  el.scrollIntoView({ block: tall ? "start" : "nearest", behavior: smooth ? "smooth" : "auto" });
}

/** Follow the fields inside `root`; returns a function that stops it. */
export function keepFieldInView(root: HTMLElement): () => void {
  const follow = (e: Event) => {
    const at = document.activeElement;
    if (!(at instanceof HTMLInputElement || at instanceof HTMLTextAreaElement || at instanceof HTMLSelectElement) || !root.contains(at)) return;
    const block = at.closest("[data-keep]");
    const fits = block && block.getBoundingClientRect().height <= (window.visualViewport?.height ?? innerHeight);
    // A box that grows while somebody writes takes its buttons along. In one taller than the screen the caret leads.
    if (fits || e.type !== "input") bringIntoView(fits ? block : at);
  };
  // The app takes its height from the same event; after it the page has its new size.
  const later = (e: Event) => requestAnimationFrame(() => follow(e));
  const vv = window.visualViewport;
  root.addEventListener("focusin", later);
  root.addEventListener("input", later);
  vv?.addEventListener("resize", later);
  return () => {
    root.removeEventListener("focusin", later);
    root.removeEventListener("input", later);
    vv?.removeEventListener("resize", later);
  };
}
