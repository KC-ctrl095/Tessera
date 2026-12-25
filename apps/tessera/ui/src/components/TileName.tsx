// The head of a tile that is no chat: what it is called, and the way into its menu. A narrow one has no room for buttons
// beside the name: there the name opens the menu, as a chat's does (ChatHeader.tsx), and the full screen is in it.
import { Show } from "solid-js";
import { touchUi } from "../lib/util";
import { toggleMaximize, workspace } from "../lib/workspace";
import { fillsFromHeader } from "./FullScreenButton";
import { Icon } from "./icons";
import { usePane, type PaneCtx } from "./PaneContext";
import type { MenuItem } from "./primitives";
import { ALT } from "./TopBar";

type OpenMenu = (at: HTMLElement) => void;

export function TileName(props: { name: string; title?: string; menu: OpenMenu }) {
  const pane = usePane();
  return (
    <Show when={pane.narrow()} fallback={<span class="title-static" title={props.title ?? props.name}>{props.name}</span>}>
      <button type="button" class="title-btn title-menu" aria-haspopup="menu" aria-label={`${props.name}: options`} title={props.title ?? props.name} onClick={(e) => props.menu(e.currentTarget)}>
        <span class="title-text">{props.name}</span>
        <Icon name="chevronDown" size={12} class="title-chev" />
      </button>
    </Show>
  );
}

/** ⋯, where the name isn't the way in. */
export function TileMenu(props: { label: string; menu: OpenMenu }) {
  const pane = usePane();
  return (
    <Show when={!pane.narrow()}>
      <button type="button" class="icon-btn" aria-label={props.label} aria-haspopup="menu" data-tip="More" onClick={(e) => props.menu(e.currentTarget)}>
        <Icon name="more" size={17} />
      </button>
    </Show>
  );
}

/** The full screen as a row of the tile's menu, where its head has no button for it. */
export const fullScreenRow = (pane: PaneCtx): MenuItem[] => {
  if (workspace.mode() !== "tile" || pane.count() < 2 || fillsFromHeader(pane)) return [];
  const full = workspace.maximized() === pane.paneId;
  return [{ label: full ? "Restore" : "Full screen", icon: full ? "minimize" : "maximize", hint: touchUi() ? undefined : `${ALT} F`, onSelect: () => toggleMaximize(pane.paneId) }];
};
