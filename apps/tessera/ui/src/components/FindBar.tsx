// Finding in a tile (Ctrl+F): the same bar for a chat, a note, a file, a terminal and a web page. It stands where the
// tile's header is, so nothing can lie over it, and what is read stays where it is.
import { Show, createEffect, createSignal, on, onCleanup, onMount, untrack } from "solid-js";
import { Portal } from "solid-js/web";
import type { FindQuery, Finder } from "../lib/find";
import type { LineFinder } from "../lib/findText";
import { touchUi } from "../lib/util";
import { Icon, Tessellate } from "./icons";
import { useBackToClose } from "./primitives";
import { MOD } from "./TopBar";
import "../styles/find.css";

/** The tile's own X comes back under the pointer: the second press of a double one is not for that. */
const pressedAway = (at: MouseEvent, close: () => void) => {
  close();
  const swallow = (e: MouseEvent) => {
    if (e.detail < 2 && Math.hypot(e.clientX - at.clientX, e.clientY - at.clientY) > 10) return;
    e.stopPropagation();
    e.preventDefault();
  };
  addEventListener("click", swallow, true);
  addEventListener("dblclick", swallow, true);
  setTimeout(() => {
    removeEventListener("click", swallow, true);
    removeEventListener("dblclick", swallow, true);
  }, 400);
};

/** What was looked for last: there again, marked, for whoever goes on with it or types something else. */
let last: FindQuery = { text: "", case: false, word: false };

export function FindBar(props: {
  /** The tile it stands in (positioned; its header is its first `.pane-head`). */
  tile: HTMLElement;
  /** "Find in chat". */
  label: string;
  finder: Finder;
  /** Asked for once more (Ctrl+F again): the words are marked to be typed over. */
  asked?: number;
  class?: string;
  /** Said in the place of the count, where nobody counts. */
  says?: string;
  /** Case and whole words count for nothing here. */
  plain?: boolean;
  /** Asked for to put other words in the place of these. */
  replace?: boolean;
  /** It leads to a hit found elsewhere (the search over all chats) by these words, however they are written there. */
  words?: string;
  close: () => void;
}) {
  let field!: HTMLInputElement, bar!: HTMLFormElement, words: HTMLInputElement | undefined;
  // One for as long as the bar is there, however it was handed over.
  const finder = untrack(() => props.finder);
  /** What is marked in the tile is what one looks for. */
  const wanted = (): Partial<FindQuery> | undefined => {
    if (props.words) return { text: props.words, case: false, word: false };
    const at = getSelection(), text = (finder.marked?.() || (at?.anchorNode && props.tile.contains(at.anchorNode) ? at.toString() : "")).trim();
    return text && text.length <= 100 && !text.includes("\n") ? { text } : undefined;
  };
  const first = wanted();
  const [query, setQuery] = createSignal<FindQuery>({ ...last, ...first });
  const other = () => !!props.replace && !!finder.replace;
  const [replacing, setReplacing] = createSignal(untrack(other));
  /** The cursor is where one types next: the words to look for, or once those are clear (`theirs`) the ones for their place. */
  const start = (theirs: boolean) => {
    // (No keyboard over what the words lead to.)
    if (props.words && touchUi()) return;
    const at = (theirs && query().text && words) || field;
    at.focus({ preventScroll: true });
    at.select();
  };
  const [by, setBy] = createSignal("");
  let looked = "", timer: ReturnType<typeof setTimeout> | undefined;
  const look = () => {
    clearTimeout(timer);
    const q = (last = query()), as = JSON.stringify(q);
    if (as === looked) return false;
    looked = as;
    finder.look(q);
    return true;
  };
  /** One letter is in every word: that waits for a second, or for Enter. */
  const soon = () => {
    clearTimeout(timer);
    if (query().text.trim().length === 1) return;
    timer = setTimeout(look, query().text ? 140 : 0);
  };
  const go = (dir: 1 | -1) => { if (!look()) finder.step(dir); };
  const change = (part: Partial<FindQuery>) => {
    setQuery({ ...query(), ...part });
    soon();
  };
  const onward = () => (finder.up ? -1 : 1);
  const close = () => {
    clearTimeout(timer);
    setReplacing(false);
    finder.close();
    props.close();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const mod = e.ctrlKey || e.metaKey, typing = e.target === field;
    if (e.isComposing) return;
    if (e.key === "Escape") close();
    else if (e.key === "F3" || (mod && !e.altKey && e.key.toLowerCase() === "g")) go(e.shiftKey ? -1 : 1);
    else if (typing && (e.key === "ArrowUp" || e.key === "ArrowDown") && !mod && !e.altKey) go(e.key === "ArrowUp" ? -1 : 1);
    else if (typing && e.key === "Enter" && e.shiftKey) go(onward() === 1 ? -1 : 1);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  // The same keys while the cursor is in the text or the message box: before those hear them, but after a list or a
  // menu that is open. Any other field (a terminal, a page of the web) keeps its own.
  const inTile = (e: KeyboardEvent) => {
    const at = document.activeElement;
    if (!at || !props.tile.contains(at) || bar.contains(at) || !/^(Escape|F3|g)$/i.test(e.key)) return;
    if (at.matches("input, textarea:not(.composer textarea)") || props.tile.querySelector("[role=listbox]") || document.querySelector(".popover, .modal-backdrop")) return;
    onKeyDown(e);
  };
  // Its second row has a place of its own: the page begins under it.
  createEffect(on(replacing, (on) => {
    const draw = () => props.tile.classList.toggle("replacing", on);
    if (finder.around) finder.around(draw);
    else draw();
  }));
  onMount(() => {
    props.tile.classList.add("finding");
    start(other() && !!first);
    if (first) look();
    addEventListener("keydown", inTile, true);
    onCleanup(useBackToClose(close));
  });
  onCleanup(() => {
    clearTimeout(timer);
    props.tile.classList.remove("finding", "replacing");
    removeEventListener("keydown", inTile, true);
  });
  createEffect(on(() => props.asked, () => {
    const now = wanted();
    // (The same words can lead to another place.)
    if (props.words) looked = "";
    if (now) change(now);
    if (other()) setReplacing(true);
    queueMicrotask(() => start(other() && !!now));
  }, { defer: true }));

  // Its arrows and "All" go out with the last hit: the cursor doesn't go with them.
  createEffect(on(() => none(), (none) => { if (none && bar.querySelector("button:focus")) field.focus({ preventScroll: true }); }, { defer: true }));

  const found = () => (query().text.trim() ? finder.found() : undefined);
  const says = () => {
    const f = found();
    if (props.says !== undefined) return props.says;
    if (!f) return "";
    const of = `${f.of.toLocaleString()}${f.more ? "+" : ""}`;
    return f.of ? (f.at ? `${f.at.toLocaleString()} of ${of}` : of) : f.busy ? "" : "Not found";
  };
  const none = () => !found()?.of && props.says === undefined;
  const Sign = (p: { on: boolean; label: string; class: string; text: string; press: () => void }) => (
    <button type="button" class={`find-sign ${p.class}`} aria-pressed={p.on} aria-label={p.label} data-tip={p.label} onClick={p.press}>{p.text}</button>
  );
  return (
    <Portal mount={props.tile}>
      <form ref={bar} class={`find-bar${props.class ? ` ${props.class}` : ""}`} classList={{ replacing: replacing() }} role="search" data-nodrag onKeyDown={onKeyDown}
        // Pressed with the mouse, its buttons leave the cursor where it is. (A phone's keyboard may go: there is more to see.)
        onMouseDown={(e) => { if (!touchUi() && !(e.target as Element).closest("label")) e.preventDefault(); }}
        onSubmit={(e) => { e.preventDefault(); go(onward()); }}>
        <div class="find-row">
          <label class="find-field">
            <Icon name="search" size={14} />
            <input ref={field} type="text" enterkeyhint="search" autocomplete="off" autocapitalize="off" spellcheck={false} maxLength={200}
              aria-label={props.label} placeholder={props.label} value={query().text} onInput={(e) => change({ text: e.currentTarget.value })} />
            <span class="find-count" role="status">{says()}<Show when={found()?.busy}><Tessellate size={9} label="Looking further back" /></Show></span>
          </label>
          <Show when={!props.plain}>
            <Sign class="find-case" label="Match case" text="Aa" on={query().case} press={() => change({ case: !query().case })} />
            <Sign class="find-word" label="Whole words" text="ab" on={query().word} press={() => change({ word: !query().word })} />
          </Show>
          <button type="button" class="icon-btn" aria-label={finder.up ? "Earlier" : "Previous"} data-tip={finder.up ? "Earlier" : "Previous"} data-kbd={finder.up ? "Enter" : "Shift Enter"} disabled={none()} onClick={() => go(-1)}><Icon name="arrowUp" size={15} /></button>
          <button type="button" class="icon-btn" aria-label={finder.up ? "Later" : "Next"} data-tip={finder.up ? "Later" : "Next"} data-kbd={finder.up ? "Shift Enter" : "Enter"} disabled={none()} onClick={() => go(1)}><Icon name="arrowDown" size={15} /></button>
          <Show when={finder.replace}>
            <button type="button" class="icon-btn" aria-label="Replace" data-tip="Replace" aria-expanded={replacing()} onClick={() => { setReplacing(!replacing()); start(replacing()); }}><Icon name="swap" size={15} /></button>
          </Show>
          <button type="button" class="icon-btn find-close" aria-label="Close find" data-tip="Close" data-kbd="Esc" onClick={(e) => pressedAway(e, close)}><Icon name="x" size={15} /></button>
        </div>
        <Show when={replacing() && finder.replace}>
          <div class="find-row">
            <label class="find-field">
              <input ref={words} type="text" autocomplete="off" aria-label="Replace with" placeholder="Replace with" value={by()} onInput={(e) => setBy(e.currentTarget.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); look(); finder.replace!(by(), e.ctrlKey || e.metaKey); } }} />
            </label>
            <button type="button" class="btn btn-sm" disabled={none()} onClick={() => { look(); finder.replace!(by(), false); }}>Replace</button>
            <button type="button" class="btn btn-sm" data-tip="All of them" data-kbd={`${MOD} Enter`} disabled={none()} onClick={() => { look(); finder.replace!(by(), true); }}>All</button>
          </div>
        </Show>
      </form>
    </Portal>
  );
}
export default FindBar;

/** Going to a line by its number: the text goes along while it is typed. Enter stays there, Escape goes back. */
export function LineBar(props: { tile: HTMLElement; finder: LineFinder; close: () => void }) {
  let field!: HTMLInputElement, bar!: HTMLFormElement;
  const { first, last, now, go, back, close } = untrack(() => props.finder);
  const [n, setN] = createSignal(0);
  const leave = (there: boolean) => {
    if (there && n()) go(n());
    else back();
    close();
    props.close();
  };
  onMount(() => {
    props.tile.classList.add("finding");
    field.focus({ preventScroll: true });
    field.select();
    onCleanup(useBackToClose(() => leave(false)));
  });
  onCleanup(() => props.tile.classList.remove("finding"));
  return (
    <Portal mount={props.tile}>
      <form ref={bar} class="find-bar" data-nodrag onSubmit={(e) => { e.preventDefault(); leave(true); }}
        // Pressed somewhere else, that is where one is now.
        onFocusOut={() => setTimeout(() => { if (document.hasFocus() && !bar.contains(document.activeElement)) props.close(); })}
        onKeyDown={(e) => {
          if (e.key !== "Escape") return;
          e.stopPropagation();
          leave(false);
        }}>
        <div class="find-row">
          <label class="find-field">
            <Icon name="hash" size={14} />
            <input ref={field} type="text" inputmode="numeric" enterkeyhint="go" autocomplete="off" maxLength={9} aria-label="Go to line" placeholder="Go to line" value={now}
              onInput={(e) => { setN(parseInt(e.currentTarget.value.replace(/\D/g, ""), 10) || 0); if (n()) go(n()); }} />
            <span class="find-count">{`${first.toLocaleString()} to ${last.toLocaleString()}`}</span>
          </label>
          <button type="button" class="icon-btn find-close" aria-label="Close" data-tip="Close" data-kbd="Esc" onClick={(e) => pressedAway(e, () => leave(true))}><Icon name="x" size={15} /></button>
        </div>
      </form>
    </Portal>
  );
}
