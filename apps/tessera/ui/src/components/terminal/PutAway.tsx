// This device's terminals that stand in no tile, at the end of the New menu: closing a tile only puts its terminal
// away. What runs there names it.
import { For, Show, createSignal } from "solid-js";
import { terminalShown } from "../../lib/reopen";
import { terminalStatus, type TerminalInfo } from "../../lib/terminal";
import { openPane } from "../../lib/workspace";
import { Icon } from "../icons";
import { closeMenu } from "../primitives";

export default function PutAway(props: { after: () => void }) {
  const [open, setOpen] = createSignal<TerminalInfo[]>([]);
  void terminalStatus().then((s) => setOpen(s.open.filter((t) => !terminalShown(t.id)).sort((a, b) => +!!b.runs - +!!a.runs)), () => {});
  const show = (t: TerminalInfo) => {
    closeMenu();
    openPane({ type: "terminal", machine: t.machine ?? null, termId: t.id });
    props.after();
  };
  return (
    <Show when={open().length}>
      <div class="menu-heading">Terminals</div>
      <For each={open()}>
        {(t) => (
          <button type="button" class="menu-item" role="menuitem" data-terminal={t.id} onClick={() => show(t)}>
            <span class="menu-icon"><Icon name="terminal" size={16} /></span>
            <span class="menu-text">
              <span class="menu-label">{t.runs ?? "Terminal"}</span>
              {/* (What runs on another computer isn't known here.) */}
              <span class="menu-desc">{t.runs ? "Still running" : t.machine ? `On ${t.place}` : "Nothing runs in it"}</span>
            </span>
          </button>
        )}
      </For>
    </Show>
  );
}
