import { Show, onCleanup, onMount, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import { Icon } from "../icons";
import { claimInert, fillsWindow, returnFocus } from "../../lib/inert";
import type { Size } from "../../lib/visualFit";
import { useBackToClose } from "../primitives";
import "../../styles/viewer.css";
import "../../styles/full-view.css";

// A web page takes the pane of its chat (it is used next to the others), an
// enlarged visual the whole window, as a photo does (`whole`). Don't take the
// keyboard from a neighbouring pane, or let Tab reach the covered composer.
// Focus has one way back: to `opener` (else `anchor`) when the view closes,
// and only while the view still has it (or nothing has it) and the opener is
// still on the page (lib/inert.ts). Another overlay covering the same pane
// keeps it covered when this one closes. Where `inert` is missing (an older
// engine) the view keeps Tab inside itself and sends focus that lands in the
// covered pane back in.
const hasInert = typeof HTMLElement !== "undefined" && "inert" in HTMLElement.prototype;
const focusable = "a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), iframe, [tabindex]:not([tabindex='-1']), [contenteditable='true']";

export function FullView(props: { anchor: HTMLElement; opener?: HTMLElement; title: string; whole?: boolean; close: () => void; children: JSX.Element }) {
  const anchor = props.anchor;
  const opener = props.opener ?? anchor;
  const pane = props.whole ? null : anchor.closest<HTMLElement>(".pane");
  let box!: HTMLDivElement;
  onMount(() => {
    // (Menus, dialogs and what is told at the edge stand beside `.shell` and stay in reach.)
    const covered = Array.from(pane?.children ?? document.querySelectorAll(".shell")).filter((el): el is HTMLElement =>
      el instanceof HTMLElement && !el.contains(box));
    const uncover = claimInert(covered);
    if (!pane) onCleanup(fillsWindow());
    box.focus({ preventScroll: true });
    onCleanup(useBackToClose(() => props.close()));
    const key = (e: KeyboardEvent) => {
      if (e.key === "Tab" && !hasInert && box.contains(document.activeElement)) {
        const stops = Array.from(box.querySelectorAll<HTMLElement>(focusable)).filter((el) => el.getClientRects().length);
        const at = stops.indexOf(document.activeElement as HTMLElement);
        const next = e.shiftKey ? (at <= 0 ? stops.at(-1) : stops[at - 1]) : at === stops.length - 1 ? stops[0] : at < 0 ? stops[0] : undefined;
        if (next) {
          e.preventDefault();
          next.focus();
        }
        return;
      }
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (!box.contains(document.activeElement) && !(document.activeElement === document.body && (!pane || pane.matches(".focused")))) return;
      e.preventDefault();
      props.close();
    };
    const inside = (e: FocusEvent) => {
      if (covered.some((el) => el.contains(e.target as Node))) box.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", key);
    if (!hasInert) document.addEventListener("focusin", inside, true);
    onCleanup(() => {
      window.removeEventListener("keydown", key);
      document.removeEventListener("focusin", inside, true);
      uncover();
      returnFocus(box, opener);
    });
  });
  return <Portal mount={pane ?? document.body}>
    <div ref={box} class="inline-full" classList={{ whole: !pane }} role="dialog" tabIndex={-1} aria-label={props.title}>
      {props.children}
    </div>
  </Portal>;
}

export function BackToChat(props: { close: () => void }) {
  return <button type="button" class="reader-back" aria-label="Back to chat" data-kbd="Esc" onClick={props.close}>
    <Icon name="arrowLeft" size={16} /> <span>Back to chat</span>
  </button>;
}

/** A visual on the whole window: its name once, what can be done with it, and all the rest is its own. */
export function FigureView(props: { anchor: HTMLElement; opener?: HTMLElement; title?: string; said?: string; actions?: JSX.Element; close: () => void; children: JSX.Element }) {
  return <FullView whole anchor={props.anchor} opener={props.opener} title={props.title || "Visual"} close={props.close}>
    <header class="figure-bar">
      <BackToChat close={props.close} />
      <div class="figure-source">
        <Show when={props.title}><strong dir="auto" title={props.title}>{props.title}</strong></Show>
        <Show when={props.said}><span>{props.said}</span></Show>
      </div>
      {props.actions}
    </header>
    {props.children}
  </FullView>;
}

/** At most this much bigger, never laid out narrower than this for it, and a little too tall it is drawn smaller. */
const MOST = 2.5, NARROWEST = 280, LEAST = 0.75;

/**
 * As big as all of it still fits, its text and all. Upright a phone has hardly more width than the chat: it is laid out
 * narrower instead. Wherever else it is, nothing goes onto a second line that had one in the chat (`was`: how wide it was there).
 */
function fillRoom(view: HTMLElement, drawing: HTMLElement, was: Size) {
  const pad = getComputedStyle(view), room = view.clientWidth - parseFloat(pad.paddingLeft) - parseFloat(pad.paddingRight);
  // A chart stretches with its box: only its letters are to grow, with the smaller side of the window.
  const plot = drawing.querySelector(".answer-plot"), ratio = view.clientHeight / 460;
  const upright = view.clientHeight > room, most = Math.max(1, Math.min(MOST, plot ? ratio : MOST, room / NARROWEST));
  // As wide as it was in the chat it is as tall as it needs to be (a ring is bigger here than there).
  const asWas = Math.max(1, room / was.w);
  drawing.style.setProperty("zoom", String(asWas));
  const tall = drawing.offsetHeight;
  const fits = (k: number) => {
    drawing.style.setProperty("zoom", String(k));
    if (!plot && !upright && k > asWas && drawing.offsetHeight > tall * 1.04) return false;
    return view.scrollHeight <= view.clientHeight + 1 && ![...drawing.querySelectorAll(".diagram-scroll, .answer-plot")].some((e) => e.scrollWidth > e.clientWidth + 1);
  };
  let lo = LEAST, hi = most;
  if (fits(most)) return;
  // Too tall for the window at any size that can be read: it scrolls.
  if (!fits(LEAST)) return void fits(1);
  for (let i = 0; i < 6; i++) {
    const k = (lo + hi) / 2;
    if (fits(k)) lo = k;
    else hi = k;
  }
  fits(lo);
}

/** What the app draws itself grows on the whole window as a page does (lib/visualFit.ts), now and when the window changes. */
export function fillView(view: HTMLElement, drawing: HTMLElement, was: Size) {
  let size = "";
  const room = new ResizeObserver(() => {
    const now = `${view.offsetWidth} ${view.offsetHeight}`;
    if (now !== size) fillRoom(view, drawing, was);
    size = now;
  });
  room.observe(view);
  onCleanup(() => room.disconnect());
}

export function Enlarge(props: { open: (anchor: HTMLButtonElement) => void; fallback?: boolean }) {
  return <button type="button" class="figure-open" classList={{ "btn btn-sm": props.fallback }} aria-label={props.fallback ? "Open" : "Enlarge visual"}
    data-tip={props.fallback ? undefined : "Enlarge visual"} aria-haspopup="dialog" onClick={e => props.open(e.currentTarget)}>
    {props.fallback && "Open"}<Icon name="maximize" size={17} />
  </button>;
}
