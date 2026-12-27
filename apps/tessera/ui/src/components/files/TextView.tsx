// A text file to read (FileTile, FileWindow): CodeMirror, read only, so a
// long log stays quick (only what's on screen is drawn), with find, line
// numbers for code and logs, long lines wrapped or not, and selecting and
// copying as anywhere. Loaded as its own chunk the first time a file opens
// (it shares CodeMirror with the notes editor).
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers } from "@codemirror/view";
import { Show, createEffect, createSignal, on, onCleanup, onMount } from "solid-js";
import { readFrom, readingAt } from "../../lib/cmReadAt";
import { ensureStyles } from "../../lib/cmStyles";
import { lineFinder, markWord, textFinder, textKeys, textSearch } from "../../lib/findText";
import type { ReadAt } from "../../lib/workspace";
import { FindBar, LineBar } from "../FindBar";

export interface TextViewHandle {
  focus: () => void;
  find: () => void;
  goToLine: () => void;
  /** Its lines have their numbers beside them. */
  numbered: boolean;
  /** What's selected (else everything). */
  text: () => string;
  /** Where one is reading, and back to it. */
  at: () => ReadAt | undefined;
  show: (at: ReadAt) => void;
}

/** Prose: no line numbers. */
const PROSE = /\.(txt|md|markdown|rst|text)$/i;

export default function TextView(props: { text: string; name: string; /** Number of its first line, for a part of a file. */ first?: number; /** The one to begin at. */ line?: number; wrap: boolean; touch: boolean; handle?: (h: TextViewHandle) => void }) {
  let host!: HTMLDivElement;
  let view: EditorView | undefined;
  /** How often it was asked for since it is there. */
  const [finding, setFinding] = createSignal(0);
  const [lining, setLining] = createSignal(false);
  const find = () => {
    setLining(false);
    setFinding(finding() + 1);
  };
  const goToLine = () => {
    setFinding(0);
    setLining(true);
  };
  const tile = () => host.closest<HTMLElement>(".file-tile, .file-window")!;
  const wrap = new Compartment();
  onMount(() => {
    view = new EditorView({
      parent: host,
      state: EditorState.create({
        // The line break a file ends with is no line of its own.
        doc: props.text.replace(/\r?\n$/, ""),
        extensions: [
          EditorState.readOnly.of(true),
          // Phones: no keyboard for a file you read (find has its own box).
          EditorView.editable.of(!props.touch),
          wrap.of(props.wrap ? EditorView.lineWrapping : []),
          PROSE.test(props.name) ? [] : lineNumbers({ formatNumber: (n) => String(n + (props.first ?? 1) - 1) }),
          textSearch(),
          // (Every place of a word: here they are only marked.)
          keymap.of(textKeys((what) => (what === "line" ? goToLine() : (markWord(view!), find())))),
          EditorView.contentAttributes.of({ "aria-label": `Text of ${props.name}`, "data-swipe": "" }),
        ],
      }),
    });
    ensureStyles(view);
    if (props.line) lineFinder(view, props.first).go(props.line);
    props.handle?.({
      // Under a finger it isn't a text box: then the keys only scroll it.
      focus: () => (props.touch ? view?.scrollDOM : view?.contentDOM)?.focus({ preventScroll: true }),
      find,
      goToLine,
      numbered: !PROSE.test(props.name),
      text: () => {
        if (!view) return props.text;
        const r = view.state.selection.main;
        return r.empty ? props.text : view.state.sliceDoc(r.from, r.to);
      },
      at: () => readingAt(view!),
      show: (at) => readFrom(view!, at),
    });
  });
  createEffect(on(() => props.wrap, (w) => view?.dispatch({ effects: wrap.reconfigure(w ? EditorView.lineWrapping : []) }), { defer: true }));
  onCleanup(() => view?.destroy());
  return <>
    <div ref={host} class="text-view" classList={{ prose: PROSE.test(props.name) }} />
    <Show when={finding()}>
      <FindBar tile={tile()} label="Find in file" finder={textFinder(view!)} asked={finding()} close={() => setFinding(0)} />
    </Show>
    <Show when={lining()}>
      <LineBar tile={tile()} finder={lineFinder(view!, props.first)} close={() => setLining(false)} />
    </Show>
  </>;
}
