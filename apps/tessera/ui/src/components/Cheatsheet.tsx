import { For, Show } from "solid-js";
import "../styles/cheatsheet.css";
import { REOPEN_KEYS } from "../lib/reopen";
import { setCheatsheetOpen } from "../lib/ui";
import { ALT, MOD, SHIFT } from "./TopBar";
import { Modal } from "./primitives";

interface Group {
  title: string;
  /** What is pressed (a space between two keys, two ways in a list), and what it does. */
  keys?: [string | string[], string][];
  /** What is done with the mouse: words, no keys. */
  mouse?: [string, string][];
  note?: string;
}
const ARROWS = "← ↓ ↑ →";
/** Left and right on a wide screen, one under the other on a narrow one. */
const SIDES: Group[][] = [
  [
    {
      title: "Tiles",
      keys: [
        [[`${MOD} N`], "New chat"],
        [[`${ALT} ↵`], "New chat beside this one"],
        [`${ALT} ${ARROWS}`, "Go to the tile there (H J K L too)"],
        [`${ALT} ${SHIFT} ${ARROWS}`, "Swap with the tile there"],
        [`${MOD} ${ALT} ${ARROWS}`, "Make the tile larger or smaller"],
        [`${ALT} F`, "One tile over all of them, and back"],
        [`${ALT} Space`, "Next layout"],
        [`${ALT} W`, "Close the tile"],
        [REOPEN_KEYS, "Bring a closed tile back"],
        [`${ALT} U`, "Next chat that waits for you"],
      ],
    },
    {
      title: "Mosaics",
      keys: [
        [[`${MOD} Tab`, `${ALT} \``], "All mosaics"],
        [`${ALT} 1…9`, "Go to a mosaic, or start one"],
        [`${ALT} ${SHIFT} 1…9`, "Take the tile there"],
      ],
    },
    {
      title: "Mouse",
      mouse: [
        ["Drag a tile's header", "To an edge, onto a tile to swap, onto a mosaic"],
        ["Drag a sidebar chat", "To an edge, or onto a tile"],
        ["Double-click a header", "One tile over all of them, and back"],
        ["Drag between tiles", "Other sizes. Double-click makes them even"],
        ["Drop a file on a chat", "It goes with the next message"],
        ["Point at a chat, type", "The words go into its message box"],
      ],
    },
  ],
  [
    {
      title: "Everywhere",
      keys: [
        [`${MOD} K`, "Search and commands"],
        [`${MOD} F`, "Find in the tile"],
        [`${MOD} B`, "Sidebar"],
        [`${MOD} ,`, "Settings"],
        [`${ALT} /`, "These shortcuts"],
      ],
    },
    {
      title: "In a chat",
      keys: [
        ["↵", "Send, also while the agent works"],
        [`${SHIFT} ↵`, "New line"],
        [`${MOD} ${SHIFT} ↵`, "Send when this turn is done"],
        ["↑", "In the empty box: what I wrote last"],
        ["Esc Esc", "In the empty box: stop the agent"],
        ["Y A N", "Allow once, allow in this chat, deny"],
        ["1…9", "Give that answer"],
      ],
    },
    {
      title: "In a note or a file",
      keys: [
        [`${MOD} ${SHIFT} ↑ ↓`, "Move the line"],
        [`${MOD} ${SHIFT} L`, "Replace a word everywhere"],
        [`${MOD} ${ALT} G`, "Go to a line"],
      ],
    },
    {
      title: "In a terminal",
      keys: [
        [`${MOD} ${SHIFT} F`, "Find"],
        [`${MOD} ${SHIFT} C`, "Copy"],
        [`${MOD} ${SHIFT} V`, "Paste"],
      ],
      note: `The tile keys work there too. ${ALT} F, and ${MOD} with one key, go to the program. An editor over the whole terminal has ${ALT} W and ${ALT} U as well: the X in the header closes the tile then.`,
    },
  ],
];

export function Cheatsheet() {
  return (
    <Modal onClose={() => setCheatsheetOpen(false)} title="Keyboard shortcuts" size="lg" class="cheatsheet">
      <div class="modal-body cheat-body">
        <For each={SIDES}>
          {(groups) => (
            <div>
              <For each={groups}>
                {(g) => (
                  <section class="cheat-group">
                    <h3>{g.title}</h3>
                    <dl>
                      <For each={g.keys}>
                        {([keys, does]) => (
                          <>
                            <dt>
                              <For each={[keys].flat()}>
                                {(way, i) => (
                                  <>
                                    <Show when={i()}><span class="cheat-or">or</span></Show>
                                    <For each={way.split(" ")}>{(k) => <kbd>{k}</kbd>}</For>
                                  </>
                                )}
                              </For>
                            </dt>
                            <dd>{does}</dd>
                          </>
                        )}
                      </For>
                      <For each={g.mouse}>
                        {([how, does]) => (
                          <>
                            <dt>{how}</dt>
                            <dd>{does}</dd>
                          </>
                        )}
                      </For>
                    </dl>
                    <Show when={g.note}><p>{g.note}</p></Show>
                  </section>
                )}
              </For>
            </div>
          )}
        </For>
      </div>
    </Modal>
  );
}
