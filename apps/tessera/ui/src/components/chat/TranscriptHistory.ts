// Reader-only paging and search jumps stay out of the initial chat bundle.
import { createEffect, createRoot, type Setter } from "solid-js";
import type { Follow } from "../../lib/follow";
import { connectionGeneration } from "../../lib/connectionGeneration";
import { historyPaging, loadOlderHistory, onBootstrapped, setState, state, type SessionState } from "../../lib/store";
import { beforePrepend, historyTo } from "../../lib/history";
import { itemSeq, type Item } from "../../lib/transcript";
import { jumpTarget, setJumpTarget, toastError } from "../../lib/ui";

export interface HistoryHost {
  session: () => SessionState;
  items: () => Item[];
  limit: () => number;
  setLimit: Setter<number>;
  scroller: HTMLDivElement;
  content: HTMLDivElement;
  follow: Follow;
  /** Offer the way back to the end, or not. */
  setDetached: (v: boolean) => void;
  /** All that is there has been in view. */
  seen: () => void;
  running: () => boolean;
  pickReading: (target?: HTMLElement) => void;
  /** Open the folded turn holding entry `seq`, if one does. */
  reveal?: (seq: number) => void;
  restoreReading?: () => void;
  releaseReading?: () => void;
  stopWatching?: () => void;
  /** The page can be scrolled to `top`, however little it holds below that. */
  reserve: (top: number) => void;
  /** The block the reader is at, while they are away from the end. */
  readingAnchor?: () => Element | undefined;
  alive: () => boolean;
}
const pending = new WeakSet<HistoryHost>();
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

/**
 * Whether a change is at or before `at` in the page. Only those can move it: what is written or
 * drawn after the reader's place leaves it where it is (a tail that gets shorter and clamps the
 * view changes the content's height, which the transcript's ResizeObserver sees).
 */
export function reaches(at: Node, r: Pick<MutationRecord, "type" | "target" | "previousSibling">): boolean {
  const after = (n: Node) => !!(at.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING) && !at.contains(n);
  if (after(r.target)) return false;
  if (r.type !== "childList" || r.target === at) return true;
  // Children of something around the reader's place: they went in or out right after `previousSibling`.
  const prev = r.previousSibling;
  return !prev || !(prev === at || prev.contains(at) || after(prev));
}

// A fold and new text can trade height in the same frame. The content box's
// ResizeObserver doesn't fire then, even though a paragraph inside it moved.
export function watchReading(h: HistoryHost, measure: () => void): void {
  if (!h.alive() || h.follow.following || h.stopWatching) return;
  // Don't force layout in a mutation callback. Several batches may arrive before paint.
  const observer = new MutationObserver((records) => {
    // Every token of a reply being written below the reader would otherwise measure the page.
    // (Earlier messages being put in above keep their own anchors: always restored.)
    const at = h.restoreReading ? undefined : h.readingAnchor?.();
    if (!at || records.some((r) => reaches(at, r))) measure();
  });
  observer.observe(h.content, { subtree: true, childList: true, characterData: true, attributeFilter: ["class", "hidden", "style"] });
  const end = h.content.lastElementChild as HTMLElement;
  // The way back is for a line, a card or a picture out of view, not for the empty space under the last
  // one. (At the page's end there is nothing further down: on a narrow screen it would lie on the last answer's buttons.)
  // While the page glides somewhere it is judged from there, or it would flash up over what was just opened.
  let height = 0;
  const look = () => {
    // Out of sight nothing has a size, and nothing is seen. (Read here, it is looked at again as it comes back.)
    if (!h.alive()) return;
    height = h.content.offsetHeight;
    const go = h.follow.ahead;
    const below = h.follow.gap() - go > 1 && end.getBoundingClientRect().top - go - 1 > h.scroller.parentElement!.getBoundingClientRect().bottom;
    h.setDetached(below);
    // With the end in view nothing is new to the reader. What comes after they leave it is.
    if (!below) h.seen();
  };
  // (A row that came between a scroll and its event is still to be made room for, before this frame is drawn.)
  const scrolled = () => { if (h.content.offsetHeight === height) look(); };
  const sizes = new ResizeObserver(look);
  sizes.observe(h.content);
  sizes.observe(h.scroller);
  h.scroller.addEventListener("scroll", scrolled, { passive: true });
  const unwatch = createRoot((dispose) => (createEffect(look), dispose));
  h.stopWatching = () => {
    unwatch();
    observer.disconnect();
    sizes.disconnect();
    h.scroller.removeEventListener("scroll", scrolled);
    h.stopWatching = undefined;
  };
  measure();
}

export async function showEarlier(h: HistoryHost): Promise<void> {
  const s = h.session();
  if (!h.alive() || pending.has(h) || s.loadingOlderHistory) return;
  // (With nothing earlier to show, being near the top is no reading further up: a short chat's end is near its top.)
  if (h.items().length <= h.limit() && !s.hasOlderHistory) return;
  pending.add(h);
  h.follow.set(false);
  let anchors: { el: HTMLElement; top: number }[] = [];
  const release = () => {
    if (h.restoreReading === restore) h.restoreReading = undefined;
    if (h.releaseReading === release) h.releaseReading = undefined;
  };
  const restore = () => {
    if (!h.alive() || h.follow.following) return release();
    if (h.follow.gesturing) { h.restoreReading = undefined; return; }
    const anchor = anchors.find((a) => a.el.isConnected);
    if (!anchor) return;
    // Residual viewport movement, not content growth: native anchoring, when
    // enabled, has already done some or all of this work.
    const delta = anchor.el.getBoundingClientRect().top - anchor.top;
    if (Math.abs(delta) > 0.5) {
      const top = h.scroller.scrollTop + delta;
      h.reserve(top);
      h.follow.scrollTo(top);
    }
    // The place picked before the page went in is still where it was. (To ask the page what is there now
    // makes the browser go through the whole chat once more: seconds, in a long one on a slow device.)
    if (!h.readingAnchor?.()) h.pickReading();
  };
  const prepare = async () => {
    // A scrollTop write cancels momentum in some WebViews. Keep the fetched
    // page pending until the gesture ends, then capture immediately before it.
    while (h.alive() && h.follow.gesturing) await new Promise((r) => setTimeout(r, 40));
    if (!h.alive()) return;
    h.pickReading();
    const view = h.scroller.getBoundingClientRect();
    anchors = [];
    // (Never a row of a page out of view: the browser would lay that page out just to say where the row is.)
    const rows = [...h.content.querySelectorAll<HTMLElement>(":scope > :is(.item, .item-page)")].flatMap((el) =>
      !el.matches(".item-page") ? el : el.getBoundingClientRect().bottom < view.top ? [] : [...el.children] as HTMLElement[]);
    for (const el of rows) {
      const r = el.getBoundingClientRect();
      if (r.bottom < view.top) continue;
      anchors.push({ el, top: r.top });
      if (anchors.length >= 8 || r.top > view.bottom) break;
    }
    h.restoreReading = restore;
    h.releaseReading = release;
  };
  const listeners = beforePrepend.get(s.info.id) ?? new Set();
  beforePrepend.set(s.info.id, listeners);
  listeners.add(prepare);
  const before = h.items().length;
  try {
    if (before > h.limit()) {
      await prepare();
      if (h.alive()) h.setLimit((n) => n + 60);
    } else if (s.hasOlderHistory) {
      const { id } = s.info, page = historyPaging.pages.get(id), connection = connectionGeneration();
      const away = () => state.conn.state !== "connected", cut = () => away() || connection !== connectionGeneration();
      if (!away()) await loadOlderHistory(id).catch((e) => { if (!cut()) throw e; });
      // Without a network it waits for one, and the line above says so.
      if (away() && h.alive()) {
        setState("sessions", id, "loadingOlderHistory", true);
        await new Promise<void>((back) => { const off = onBootstrapped(() => { off(); back(); }); });
        if (state.sessions[id]) setState("sessions", id, "loadingOlderHistory", false);
      }
      if (!h.alive()) return;
      h.setLimit((n) => n + Math.max(60, h.items().length - before));
      // Hidden-only pages still advance. Continue only this explicit top-read, also when the line broke on the way.
      if (h.items().length <= before && s.hasOlderHistory && (historyPaging.pages.get(id) !== page || cut())) {
        await frame();
        if (h.alive() && !h.follow.following && h.scroller.scrollTop < 200) {
          pending.delete(h);
          return showEarlier(h);
        }
      }
    }
    if (h.alive()) {
      restore();
      await frame();
      if (h.alive() && h.restoreReading === restore) restore();
      // The transcript's ResizeObserver continues restoring late markdown,
      // images and content-visibility layout until the reader moves again.
    }
  } catch (e) { toastError(e, "Could not load earlier messages"); }
  finally {
    listeners.delete(prepare);
    if (!listeners.size) beforePrepend.delete(s.info.id);
    pending.delete(h);
  }
}

export async function jump(h: HistoryHost, target: NonNullable<ReturnType<typeof jumpTarget>>): Promise<void> {
  const valid = () => h.alive() && jumpTarget() === target;
  try {
    await historyTo(target.sessionId, target.seq, valid);
    if (!valid()) return;
    h.reveal?.(target.seq);
    const items = h.items(), index = items.findIndex((it) => itemSeq(it) >= target.seq);
    if (index >= 0) h.setLimit(Math.max(h.limit(), items.length - index + 10));
    await frame();
    if (!valid()) return;
    let best: HTMLElement | undefined, seq = Infinity;
    for (const el of h.content.querySelectorAll<HTMLElement>("[data-seq]")) {
      const value = Number(el.dataset.seq);
      if (value >= target.seq && value < seq) { best = el; seq = value; }
    }
    if (!best) return;
    h.follow.set(false);
    h.releaseReading?.();
    // In the middle, or from its first line where it is longer than the view.
    best.classList.add("flash");
    best.scrollIntoView({ block: best.offsetHeight > h.scroller.clientHeight - 32 ? "start" : "center", behavior: "instant" });
    h.pickReading(best);
    setTimeout(() => best?.classList.remove("flash"), 2200);
    if (valid()) setJumpTarget(null);
  } catch (e) { if (valid()) toastError(e, "Could not find this message"); }
}
