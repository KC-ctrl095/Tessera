// Where a link in a note goes: one field that finds the other notes by name and takes an address.
import { For, Show, createMemo, createSignal } from "solid-js";
import { linkAddress } from "../../lib/boardUrls";
import { displayAddress } from "../../lib/browser";
import { nameRank } from "../../lib/search";
import { Icon, type IconName } from "../icons";
import { Modal } from "../primitives";

type Note = { id: string; title: string };

export function LinkBox(props: { at: string; notes: Note[]; onPick: (goes: Note | { url: string }) => void; onClose: () => void }) {
  const [typed, setTyped] = createSignal(props.at);
  const url = () => linkAddress(typed());
  const notes = createMemo(() => {
    const words = typed().trim();
    if (!words) return props.notes;
    return props.notes
      .map((note) => ({ note, rank: nameRank(note.title, words) }))
      .filter((n) => n.rank)
      .sort((a, b) => b.rank - a.rank)
      .map((n) => n.note);
  });
  let list!: HTMLDivElement;
  const rows = () => [...list.querySelectorAll("button")];
  const row = (icon: IconName, label: string, goes: Note | { url: string }) => (
    <button type="button" class="menu-item" onClick={() => props.onPick(goes)}>
      <span class="menu-icon"><Icon name={icon} size={16} /></span>
      <span class="link-name">{label}</span>
    </button>
  );
  return (
    <Modal title="Link to" size="sm" onClose={props.onClose}>
      <form
        class="modal-body link-box"
        // Enter takes the first.
        onSubmit={(e) => { e.preventDefault(); rows()[0]?.click(); }}
        onKeyDown={(e) => {
          const by = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
          if (!by) return;
          e.preventDefault();
          const all = [e.currentTarget.querySelector("input")!, ...rows()];
          all[(all.indexOf(document.activeElement as HTMLInputElement) + by + all.length) % all.length].focus();
        }}
      >
        <input class="input" aria-label="Note or web address" placeholder="Note or web address" autocomplete="off" autocapitalize="off" spellcheck={false} enterkeyhint="go"
          value={typed()} onInput={(e) => setTyped(e.currentTarget.value)} onFocus={(e) => e.currentTarget.select()} />
        <div class="link-list" ref={list}>
          <Show when={url()}>{(u) => row("globe", displayAddress(u()), { url: u() })}</Show>
          <For each={notes().slice(0, 60)}>{(n) => row("note", n.title, n)}</For>
          <Show when={!url() && !notes().length}><p class="muted small">{typed().trim() ? "No note is called that." : "No other notes yet."}</p></Show>
        </div>
      </form>
    </Modal>
  );
}
