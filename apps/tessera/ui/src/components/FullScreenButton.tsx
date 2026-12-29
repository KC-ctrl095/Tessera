// One tile over the whole screen, and back. Opened foldables and tablets have the button in every tile's
// header while there is more than one, unless it is narrow (its menu has it then). On a computer only the way back shows: there a tile fills the mosaic
// by a double-click on its header, from its options or with Alt+F. On a phone, which has no top bar, the same
// place says that there is no connection.
import { Show } from "solid-js";
import { touchUi } from "../lib/util";
import { toggleMaximize, workspace } from "../lib/workspace";
import { Offline } from "./Connection";
import { Icon } from "./icons";
import { newInHeader } from "./NewMenu";
import { usePane, type PaneCtx } from "./PaneContext";
import { ALT } from "./TopBar";

/** The header has the button: nothing else needs to offer it. */
export const fillsFromHeader = (pane: PaneCtx) => workspace.mode() === "dual" || (workspace.mode() === "tile" && touchUi() && !pane.narrow() && workspace.layoutKind() !== "monocle");

export function FullScreenButton() {
  const pane = usePane();
  const full = () => workspace.maximized() === pane.paneId;
  const label = () => (touchUi() || workspace.mode() === "dual" ? (full() ? "Exit full screen" : "Full screen") : "Restore tile");
  return (
    <Show when={workspace.mode() !== "mobile" && pane.count() > 1 && (full() || fillsFromHeader(pane))}
      fallback={<Show when={newInHeader() && pane.showMenuButton()}><Offline /></Show>}>
      <button type="button" class="icon-btn head-max" aria-label={label()} aria-pressed={full()} data-tip={full() && !touchUi() ? "Restore" : label()} data-kbd={`${ALT} F`}
        onClick={() => toggleMaximize(pane.paneId)}>
        <Icon name={full() ? "minimize" : "maximize"} size={14} />
      </button>
    </Show>
  );
}
