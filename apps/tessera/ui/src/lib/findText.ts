// Finding in a text that is an editor: a note, a file that is read. CodeMirror looks for the hits and marks them while
// its own panel is open. That panel is empty: the bar is the one of every tile (components/FindBar.tsx).
import { defaultKeymap, moveLineDown, moveLineUp } from "@codemirror/commands";
import { SearchQuery, closeSearchPanel, openSearchPanel, replaceAll, replaceNext, search, selectNextOccurrence, setSearchQuery } from "@codemirror/search";
import { EditorSelection, StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet, type KeyBinding } from "@codemirror/view";
import { createSignal } from "solid-js";
import { touchUi } from "./util";
import { Marks, inView, matcher, openTo, placesIn, type FindQuery, type Finder, type Found } from "./find";

/** The line one went to stands out until the cursor goes elsewhere. */
const wentTo = StateEffect.define<number>();
const lineMark = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(marks, tr) {
    for (const e of tr.effects) if (e.is(wentTo)) return Decoration.set(Decoration.line({ class: "cm-went" }).range(e.value));
    return tr.selection ? Decoration.none : marks.map(tr.changes);
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** (At the top: one that isn't drawn at the bottom counts as high as the whole text, and a hit is kept clear of it.) */
export const textSearch = () => [search({ createPanel: () => ({ dom: document.createElement("div"), top: true }) }), lineMark];

/**
 * An editor's keys. Alt with an arrow or a letter goes from tile to tile, in a text as anywhere: a line is moved with
 * Ctrl and Shift. `ask` opens the bar for a line's number, or for a word everywhere it is.
 */
export const textKeys = (ask: (what: "line" | "replace") => void, more: readonly KeyBinding[] = []): KeyBinding[] => [
  ...[...more, ...defaultKeymap].filter((k) => !/^(Shift-)?Alt-/.test(k.key ?? "")),
  { key: "Ctrl-Shift-ArrowUp", run: moveLineUp },
  { key: "Ctrl-Shift-ArrowDown", run: moveLineDown },
  { key: "Mod-d", run: selectNextOccurrence, preventDefault: true },
  { key: "Mod-Shift-l", run: () => (ask("replace"), true) },
  { key: "Mod-Alt-g", run: () => (ask("line"), true) },
];

/**
 * The text stands somewhere else, and its editor hears so at once. It hears of scrolling a moment later, and one that gets
 * the cursor at its very top until then goes back to where it stood before (for the browsers that lose the place).
 */
function standAt(view: EditorView, top: number) {
  view.scrollDOM.scrollTop = top;
  view.scrollDOM.dispatchEvent(new Event("scroll"));
}

/** The word the cursor is in is marked, unless something is already: that is what one looks for everywhere. */
export function markWord(view: EditorView) {
  const at = view.state.selection.main, word = at.empty && view.state.wordAt(at.head);
  if (word) view.dispatch({ selection: word });
}

/** Going to a line by its number (`first`: that of the first one, in a part of a file). */
export function lineFinder(view: EditorView, first = 1) {
  const { main } = view.state.selection, was = view.scrollDOM.scrollTop, { doc } = view.state;
  return {
    first,
    last: first + doc.lines - 1,
    now: first + doc.lineAt(main.head).number - 1,
    go: (n: number) => {
      const { from } = view.state.doc.line(Math.min(Math.max(n - first + 1, 1), view.state.doc.lines));
      view.dispatch({ selection: { anchor: from }, effects: [wentTo.of(from), EditorView.scrollIntoView(from, { y: "center" })] });
    },
    /** Not there after all: back to where one was. */
    back: () => {
      view.dispatch({ selection: main });
      standAt(view, was);
    },
    close: () => { if (!touchUi()) view.focus(); },
  };
}
export type LineFinder = ReturnType<typeof lineFinder>;

/** So many are counted, no more: "2,000+" says enough. */
const MOST = 2000;

export function textFinder(view: EditorView): Finder {
  const [found, setFound] = createSignal<Found>();
  // What an editor draws in the place of its text (a table) hides the marks: those are set on what is drawn.
  const drawn = new Marks();
  let query: FindQuery | undefined, spec: SearchQuery | undefined, by = "";
  let hits: { from: number; to: number }[] = [], doc: unknown, more = false;
  /** From where one looks: the cursor, unless it is out of view. */
  let origin = view.state.selection.main.from;
  // (A height in the text: what stands over it, like a note's title, scrolls along with it.)
  const above = view.scrollDOM.getBoundingClientRect().top - view.documentTop;
  const top = view.lineBlockAtHeight(above), end = view.lineBlockAtHeight(above + view.scrollDOM.clientHeight);
  if (origin < top.from || origin > end.to) origin = top.from;

  const count = () => {
    if (!spec?.valid) return;
    if (doc !== view.state.doc) {
      doc = view.state.doc;
      hits = [];
      const all = spec.getCursor(view.state);
      for (let m = all.next(); !m.done && hits.length <= MOST; m = all.next()) hits.push({ from: m.value.from, to: m.value.to });
      if ((more = hits.length > MOST)) hits.pop();
    }
    return hits;
  };
  const say = () => {
    const at = view.state.selection.main;
    setFound({ at: hits.findIndex((h) => h.from === at.from && h.to === at.to) + 1, of: hits.length, more });
    paint();
  };
  const paint = () => {
    const re = query && matcher(query);
    if (!re) return drawn.clear();
    const all: Range[] = [];
    let now: Range | undefined;
    for (const box of view.contentDOM.querySelectorAll<HTMLElement>(".cm-table")) {
      const from = view.posAtDOM(box), places = placesIn(box, re), at = view.state.selection.main.from;
      all.push(...places);
      const inside = hits.filter((h) => h.from >= from && h.from <= view.lineBlockAt(from).to);
      const i = inside.findIndex((h) => h.from === at);
      if (i >= 0) now = places[i];
    }
    drawn.show(all, now);
    if (now) {
      openTo(now, view.scrollDOM);
      if (!inView(now, view.scrollDOM)) view.scrollDOM.scrollTop += now.getBoundingClientRect().top - view.scrollDOM.getBoundingClientRect().top - view.scrollDOM.clientHeight / 3;
    }
  };
  const go = (hit?: { from: number; to: number }) => {
    if (hit) {
      // In view already, nothing moves.
      const box = view.scrollDOM.getBoundingClientRect(), at = view.coordsAtPos(hit.from);
      const seen = !!at && at.top >= box.top + 12 && at.bottom <= box.bottom - 12;
      const place = EditorSelection.range(hit.from, hit.to);
      view.dispatch({ selection: place, effects: EditorView.scrollIntoView(place, { y: seen ? "nearest" : "center", x: "nearest", xMargin: 40 }), userEvent: "select.search" });
    }
    say();
    // What is drawn there once it is in view.
    requestAnimationFrame(paint);
  };
  const set = () => {
    if (!query) return;
    // (An editor's own look at `\n` and the like: here what is typed is what is looked for.)
    spec = new SearchQuery({ search: query.text.trim(), caseSensitive: query.case, wholeWord: query.word, literal: true, replace: by });
    openSearchPanel(view);
    view.dispatch({ effects: setSearchQuery.of(spec) });
    doc = undefined;
    count();
  };
  return {
    look(q) {
      query = q.text.trim() ? q : undefined;
      if (!query) {
        spec = undefined;
        closeSearchPanel(view);
        drawn.clear();
        return void setFound(undefined);
      }
      set();
      go(hits.find((h) => h.from >= origin) ?? hits[0]);
    },
    step(dir) {
      if (!count()?.length) return say();
      const at = view.state.selection.main;
      const next = dir > 0 ? hits.find((h) => h.from >= at.to && h.from !== at.from) ?? hits[0] : hits.findLast((h) => h.to <= at.from) ?? hits[hits.length - 1];
      origin = next.from;
      go(next);
    },
    found,
    around(draw) {
      const box = view.scrollDOM, top = () => box.getBoundingClientRect().top, was = top();
      draw();
      standAt(view, box.scrollTop + top() - was);
      const now = hits.find((h) => h.from === view.state.selection.main.from);
      if (now) go(now);
    },
    marked: () => view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to),
    replace: view.state.readOnly ? undefined : (words, all) => {
      by = words;
      const at = view.state.selection.main.from;
      set();
      if (all) replaceAll(view);
      else {
        const now = hits.find((h) => h.from === at);
        if (!now) return go(hits.find((h) => h.from >= at) ?? hits[0]);
        replaceNext(view);
      }
      count();
      say();
    },
    close() {
      closeSearchPanel(view);
      drawn.clear();
      // At the last hit one goes on. (Under a finger that would bring up the keyboard.)
      if (!touchUi()) view.focus();
    },
  };
}
