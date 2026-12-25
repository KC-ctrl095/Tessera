// The same in an editor (lib/readAt.ts), for a file's text and a note: the first character in view, and how far its row
// is from the edge. At the very top, where a note has its title, there is nothing to go back to.
import { EditorView } from "@codemirror/view";
import type { ReadAt } from "./workspace";

export function readingAt(v: EditorView): ReadAt | undefined {
  if (!v.dom.isConnected) return;
  const { scrollTop, scrollLeft: left } = v.scrollDOM;
  if (scrollTop < 1) return { top: 0, left };
  const edge = v.scrollDOM.getBoundingClientRect().top;
  const top = v.posAtCoords({ x: v.contentDOM.getBoundingClientRect().left + 1, y: edge + 2 }, false);
  return { top, left, by: Math.round((v.coordsAtPos(top)?.top ?? edge) - edge) };
}

export function readFrom(v: EditorView, { top, left, by }: ReadAt) {
  if (by !== undefined) v.dispatch({ effects: EditorView.scrollIntoView(Math.min(top, v.state.doc.length), { y: "start", yMargin: by }) });
  if (left) v.requestMeasure({ read: () => {}, write: (_, view) => { view.scrollDOM.scrollLeft = left; } });
}
