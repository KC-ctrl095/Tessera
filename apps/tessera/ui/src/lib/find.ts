// Finding words, the same in every tile: what counts as a hit, where hits stand on a page that is drawn, and the marks
// on them. The bar is components/FindBar.tsx; a chat adds what is folded away or further back (components/chat/ChatFind.tsx),
// an editor has its own marks (lib/findText.ts).
import { createSignal } from "solid-js";
import { literal, spelled } from "./spelled";

export interface FindQuery {
  text: string;
  /** Capital letters count. */
  case: boolean;
  /** Whole words only. */
  word: boolean;
}

/** Which of how many. `more`: there may be others further back; `busy`: still looking there. */
export interface Found {
  at: number;
  of: number;
  more?: boolean;
  busy?: boolean;
}

/** What a tile finds with. */
export interface Finder {
  /** Looks for this, and goes to the hit nearest to where one reads. Nothing to look for: the marks go. */
  look: (q: FindQuery) => void;
  /** To the next hit down the page (1), or up (-1). */
  step: (dir: 1 | -1) => void;
  found: () => Found | undefined;
  /** Enter goes up the page: in a chat, to what was said before. */
  up?: boolean;
  /** This hit, or all of them, in other words. */
  replace?: (by: string, all: boolean) => void;
  /** What is marked in an editor: it may not have the cursor. */
  marked?: () => string;
  /** The bar got a row more, or less (`draw`): what is read stands still, and the hit doesn't lie under it. */
  around?: (draw: () => void) => void;
  close: () => void;
}

const LETTER = "[\\p{L}\\p{N}_]";
/** What is looked for, however it is written ("fuer" and "für"), unless it is to be just as it was typed. A space also stands for the end of a line. */
export function matcher(q: FindQuery): RegExp | undefined {
  const text = q.text.trim();
  if (!text) return;
  const words = text.split(/\s+/).map((w) => (q.case || text.length > 200 ? literal(w) : spelled(w))).join("\\s+");
  return new RegExp(q.word ? `(?<!${LETTER})${words}(?!${LETTER})` : words, q.case ? "gu" : "giu");
}

/** How often it is in `text`. */
export const countIn = (text: string, re: RegExp) => text.match(re)?.length ?? 0;

/** On the page, and no part of its words: signs, times, what only a screen reader says, what is folded away. */
const ASIDE = ".sr-only, [hidden], .icon-btn, .msg-foot, .code-head, .find-bar, textarea, script, style, details:not([open]) > :not(summary)";
/** Within a line. A hit can go from one into the next, never from a paragraph into another. */
const INLINE = /^(A|ABBR|B|CODE|DEL|EM|I|INS|KBD|MARK|S|SMALL|SPAN|STRONG|SUB|SUP|U)$/;

/** Every place in the words of `root`, in order (at most `most`). */
export function placesIn(root: Element, re: RegExp, most = 1000, aside = ""): Range[] {
  const out: Range[] = [];
  const skip = aside ? `${ASIDE}, ${aside}` : ASIDE;
  let nodes: Text[] = [], block: Element | null = null;
  const flush = () => {
    const text = nodes.map((n) => n.data).join("");
    let i = 0, start = 0;
    /** The node a place is in, and where in it. A hit begins in the node that has its first letter and ends in the one that has its last. */
    const at = (pos: number): [Text, number] => {
      while (pos > start + nodes[i].length) start += nodes[i++].length;
      return [nodes[i], pos - start];
    };
    re.lastIndex = 0;
    for (let m; out.length < most && (m = re.exec(text)); ) {
      const place = document.createRange();
      const [from, a] = at(m.index + 1);
      place.setStart(from, a - 1);
      place.setEnd(...at(m.index + m[0].length));
      out.push(place);
    }
    nodes = [];
  };
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (n) =>
    n instanceof Element ? (n.matches(skip) ? NodeFilter.FILTER_REJECT : n.localName === "br" ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP) : NodeFilter.FILTER_ACCEPT);
  while (out.length < most && walk.nextNode()) {
    const node = walk.currentNode;
    let el = node.parentElement!;
    while (el !== root && INLINE.test(el.tagName)) el = el.parentElement!;
    if (el !== block || !(node instanceof Text)) {
      flush();
      block = el;
    }
    if (node instanceof Text && node.length) nodes.push(node);
  }
  if (out.length < most) flush();
  return out;
}

/** The marks of all tiles are the page's own (styles/find.css): nothing in the text changes for them. */
const marked = (name: string) => {
  const all = CSS.highlights;
  if (!all) return;
  let set = all.get(name);
  if (!set) {
    all.set(name, (set = new Highlight()));
    // The one that stands out lies over the others.
    if (name === "find-at") set.priority = 1;
  }
  return set;
};
export class Marks {
  private all: Range[] = [];
  private at?: Range;
  show(all: Range[], at?: Range) {
    this.clear();
    this.all = all;
    this.at = at;
    for (const r of all) marked("find")?.add(r);
    if (at) marked("find-at")?.add(at);
  }
  clear() {
    for (const r of this.all) marked("find")?.delete(r);
    if (this.at) marked("find-at")?.delete(this.at);
    this.all = [];
    this.at = undefined;
  }
}

/** Boxes on `page` that scroll by themselves (a step's output, a wide table) show the place too. */
export function openTo(place: Range, page: Element) {
  for (let el = place.startContainer.parentElement; el && el !== page; el = el.parentElement) {
    if (el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1) continue;
    const { overflowX, overflowY } = getComputedStyle(el), box = el.getBoundingClientRect(), at = place.getBoundingClientRect();
    if (/auto|scroll/.test(overflowY) && (at.top < box.top || at.bottom > box.bottom)) el.scrollTop += at.top - box.top - el.clientHeight / 2;
    if (/auto|scroll/.test(overflowX) && (at.left < box.left || at.right > box.right)) el.scrollLeft += at.left - box.left - el.clientWidth / 2;
  }
}
/** It can be read where the page is now. `under`: so much of the page's end is covered. */
export function inView(place: Range, page: Element, under = 28) {
  const box = page.getBoundingClientRect(), at = place.getBoundingClientRect();
  return at.top >= box.top + 28 && at.bottom <= box.bottom - under;
}

/** Finds on a page that is all there: a Markdown file as it is drawn. `aside`: what on it is not looked through. */
export function pageFinder(page: HTMLElement, aside = ""): Finder {
  const marks = new Marks();
  const [found, setFound] = createSignal<Found>();
  let all: Range[] = [], now = 0;
  const go = (i: number) => {
    const place = all[(now = i)];
    marks.show(all, place);
    setFound({ at: place ? i + 1 : 0, of: all.length });
    if (!place) return;
    openTo(place, page);
    if (!inView(place, page)) page.scrollTop += place.getBoundingClientRect().top - page.getBoundingClientRect().top - page.clientHeight / 3;
  };
  return {
    look(q) {
      const re = matcher(q), at = all[now]?.cloneRange();
      all = re ? placesIn(page, re, 1000, aside) : [];
      if (!re) return marks.clear(), void setFound(undefined);
      // From the hit one is at, else from what is in view.
      const top = page.getBoundingClientRect().top;
      const next = all.findIndex((r) => (at ? r.compareBoundaryPoints(Range.START_TO_START, at) >= 0 : r.getBoundingClientRect().bottom > top));
      go(Math.max(0, next));
    },
    step: (dir) => { if (all.length) go((now + dir + all.length) % all.length); },
    found,
    close: () => marks.clear(),
  };
}
