// The one way to start something new, the same on every device: a press on the
// pencil is a new chat, the rest is in this menu. It is behind the chevron beside
// it in the top bar of computers and unfolded phones. A phone has the pencil in
// the header of the tile (top right): held, it opens the menu, and so does the +
// over the list. Everyday things first; what is rarer one step deeper, behind More
// (it opens in place, no second menu or sheet).
import { Suspense, lazy } from "solid-js";
import { newPrivateChat } from "../lib/actions";
import { spawnTile } from "../lib/spawn";
import { openBotEditor, openChannelEditor, openJobEditor } from "../lib/ui";
import { touchUi } from "../lib/util";
import { firstFreeWorkspace, newWorkspace, workspace } from "../lib/workspace";
import { Icon } from "./icons";
import { longPress, openMenu, type MenuItem } from "./primitives";
import { ALT, MOD } from "./TopBar";
import "../styles/ux-chat.css";

const PutAway = lazy(() => import("./terminal/PutAway"));

export const PRIVATE_CHAT_SUMMARY = "Kept in server memory, not on disk or on other devices. Closing the chat deletes it. The model provider still receives your messages.";
/** The New menu's rows, each with one line about it; `after` runs once one is picked (a phone's drawer closes). */
export function newItems(after: () => void = () => {}): MenuItem[] {
  const pick = (fn: () => unknown) => () => {
    fn();
    after();
  };
  const freeMosaic = firstFreeWorkspace();
  return [
    { label: "Chat", icon: "chat", description: "Ask anything, run tasks", hint: touchUi() ? undefined : `${MOD} N`, onSelect: pick(() => spawnTile("chat")) },
    { label: "Private chat", icon: "veil", description: "Not saved, gone when closed", onSelect: pick(() => newPrivateChat()) },
    { label: "Note", icon: "note", description: "Write and keep notes", onSelect: pick(() => spawnTile("note")) },
    { label: "Web view", icon: "globe", description: "A browser you and the agent share", onSelect: pick(() => spawnTile("url")) },
    {
      label: "More",
      description: "Bot, channel, scheduled task, terminal, mosaic",
      more: [
        { label: "Bot", icon: "bot", description: "A helper with its own name and job", onSelect: pick(() => openBotEditor()) },
        { label: "Channel", icon: "hash", description: "A room where your bots work together", onSelect: pick(() => openChannelEditor()) },
        { label: "Scheduled task", icon: "clock", description: "A reminder, or work at set times", onSelect: pick(() => openJobEditor()) },
        { label: "Terminal", icon: "terminal", description: "A command line, for you only", onSelect: pick(() => spawnTile("terminal")) },
        {
          label: "Mosaic",
          icon: "newMosaic",
          description: "A new screen of tiles",
          hint: touchUi() || freeMosaic < 0 ? undefined : `${ALT} ${freeMosaic + 1}`,
          disabled: freeMosaic < 0,
          onSelect: pick(() => newWorkspace()),
        },
      ],
    },
    { row: () => <Suspense><PutAway after={after} /></Suspense> },
  ];
}

/** Open the New menu at `anchor` (a compact menu, never a big sheet). */
export function openNewMenu(anchor: HTMLElement, after?: () => void) {
  openMenu(anchor, newItems(after), "bottom-end", { sheet: false, class: "new-menu" });
}

/** A phone's New button, at the top right of the tile on screen: a chat, as the same sign everywhere; held, the menu. */
export function NewTileButton() {
  let button!: HTMLButtonElement;
  return (
    <button
      ref={button}
      type="button"
      class="icon-btn head-new"
      aria-label="New chat"
      data-keep-focus
      {...longPress(() => openNewMenu(button))}
      onContextMenu={(e) => {
        e.preventDefault();
        if (!touchUi()) openNewMenu(button);
      }}
      onClick={() => spawnTile("chat")}
    >
      <Icon name="compose" size={18} />
    </button>
  );
}

/** Whether tiles' headers carry New (phones: no top bar there). */
export const newInHeader = () => workspace.mode() === "mobile";
