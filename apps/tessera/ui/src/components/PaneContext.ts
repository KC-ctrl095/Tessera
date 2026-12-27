import { createContext, useContext } from "solid-js";
import { workspace } from "../lib/workspace";

export interface PaneCtx {
  paneId: string;
  /** Begin dragging this pane (header drag → swap with the drop target). */
  startDrag: (e: PointerEvent) => void;
  /** Whether this pane should show the drawer (menu) button. */
  showMenuButton: () => boolean;
  /** Mobile/dual carousel: index and count, for the page dots. */
  index: () => number;
  count: () => number;
  /** One of several tiles, too narrow for buttons beside its name: the menu behind the name has them. */
  narrow: () => boolean;
  /** The tile is on screen (active mosaic, current page, not hidden behind another). */
  visible: () => boolean;
}

export const PaneContext = createContext<PaneCtx>();

/** Phones and foldables (folded or not) have one quiet line over a tile; its title opens everything else. */
export const compactHead = () => workspace.mode() !== "tile";
/**
 * …and no room in it for what the chat is doing, unless it has an opened foldable to itself. Then the words stand
 * right above its message box (components/chat/Activity.tsx), anywhere else in the header: in one place, never both.
 */
export const terseHead = (pane: PaneCtx) => workspace.mode() === "mobile" || (compactHead() && pane.count() > 1 && !workspace.maximized());

export function usePane(): PaneCtx {
  const ctx = useContext(PaneContext);
  if (!ctx) throw new Error("usePane outside PaneContext");
  return ctx;
}
