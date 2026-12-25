import { For, Show, createEffect, createMemo, on, onCleanup, onMount, type JSX } from "solid-js";
import { stateWords } from "../lib/chatState";
import { dropHint, liveDrag } from "../lib/dragState";
import { goToMosaic } from "../lib/needs";
import { setDrawerOpen, setToastSlot, toast } from "../lib/ui";
import { firstState, mosaicState, switchWorkspace, usedWorkspaces, workspace, type LayoutKind, type Rect } from "../lib/workspace";
import { touchUi } from "../lib/util";
import { Offline } from "./Connection";
import { Icon, type IconName } from "./icons";
import { mosaicActions, openMosaics } from "../lib/mosaicsPage";
import { longPress, openMenu, type MenuItem } from "./primitives";
import { spawnTile } from "../lib/spawn";
import { openNewMenu } from "./NewMenu";
import { NotificationBell } from "./NotificationBell";
import { StateSign } from "./StateLine";

export const LAYOUT_ICON: Record<LayoutKind, IconName> = {
  dwindle: "layoutDwindle",
  master: "layoutMaster",
  columns: "layoutColumns",
  rows: "layoutRows",
  grid: "layoutGrid",
  monocle: "layoutMonocle",
};

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
export const MOD = isMac ? "⌘" : "Ctrl";
export const ALT = isMac ? "⌥" : "Alt";
export const SHIFT = isMac ? "⇧" : "Shift";

/** A mosaic's tiles as they lie on the screen, very small. */
function TinyMap(props: { i: number }) {
  // Two at a time they stand in a row, whatever the arrangement on a wide screen.
  const panes = createMemo((): [string, Rect][] => {
    const row = workspace.orderOf(props.i);
    return workspace.mode() === "dual" ? row.map((id, k) => [id, { x: k / row.length, y: 0, w: 1 / row.length, h: 1 }]) : [...workspace.geometryOf(props.i, workspace.areaSize()).panes];
  });
  return (
    <span class="ws-map" aria-hidden="true">
      <For each={panes()}>
        {([id, r]) => <i classList={{ f: workspace.focusedOf(props.i) === id }} style={{ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `calc(${r.w * 100}% - 1px)`, height: `calc(${r.h * 100}% - 1px)` }} />}
      </For>
    </span>
  );
}

const rename = (i: number) => void mosaicActions.load().then((m) => m?.renameMosaic(i));

/**
 * Mosaics in use (plus the active one) by their names, in the top bar and in a phone's drawer.
 * One sign says what is first to know of a mosaic's chats, in the place of its little map.
 */
export function WorkspaceStrip(props: { onPick?: () => void; tabs?: boolean }) {
  let strip!: HTMLElement;
  /** Whole names only, as many as there is room for. The last ones go first: never the open one, and one that waits for the person only after all others. */
  const fit = () => {
    const tabs = ([...strip.children] as HTMLElement[]).reverse();
    for (const t of tabs) t.hidden = false;
    for (const stay of [".active, [data-state=needs]", ".active"]) for (const t of tabs) if (strip.scrollWidth > strip.clientWidth && !t.matches(stay)) t.hidden = true;
  };
  onMount(() => {
    // (While they don't fill the bar, the room behind them is what changes.)
    const watch = new ResizeObserver(() => requestAnimationFrame(fit));
    for (const e of [strip, strip.parentElement!.querySelector(".tb-toasts") ?? strip.parentElement!]) watch.observe(e);
    onCleanup(() => watch.disconnect());
    createEffect(on(() => [workspace.active(), ...usedWorkspaces().map((i) => mosaicState(i)?.kind + workspace.titleOf(i))].join(), fit));
  });
  const hinted = (i: number) => {
    const h = dropHint();
    return !!h && "ws" in h && h.ws === i;
  };
  return (
    <nav ref={strip} class="ws-strip" classList={{ "mosaic-tabs": props.tabs }} aria-label="Mosaics">
      <For each={usedWorkspaces()}>
        {(i) => {
          const tiles = () => workspace.orderOf(i).length;
          const active = () => workspace.active() === i;
          const now = createMemo(() => mosaicState(i));
          const local = () => workspace.localOf(i);
          const label = () =>
            [`${workspace.titleOf(i)}${local() ? ", only on this device" : ""}: ${tiles() ? `${tiles()} tile${tiles() === 1 ? "" : "s"}` : "empty"}`, stateWords(now())].filter(Boolean).join(". ");
          return (
            <button
              type="button"
              class="ws-pill"
              data-ws={i}
              data-state={now()?.kind}
              classList={{ active: active(), empty: !tiles(), hint: hinted(i) }}
              aria-current={active() ? "true" : undefined}
              aria-label={label()}
              data-tip={[`${workspace.titleOf(i)}${local() ? " · only on this device" : ""}`, stateWords(now())].filter(Boolean).join("\n")}
              data-kbd={`${ALT} ${i + 1}`}
              onClick={() => {
                goToMosaic(i);
                props.onPick?.();
              }}
              onDblClick={() => props.tabs && rename(i)}
              onKeyDown={(e) => {
                if (e.key !== "F2") return;
                e.preventDefault();
                rename(i);
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                void mosaicActions.load().then((m) => m && openMenu({ x: e.clientX, y: e.clientY }, m.mosaicMenuItems(i, () => switchWorkspace(i))));
              }}
            >
              <span class="ws-num ws-title">{workspace.titleOf(i)}</span>
              <Show when={local()}>
                <Icon name="lock" size={10} class="ws-lock" />
              </Show>
              <span class="ws-end">
                <Show when={now()} fallback={<Show when={tiles() > 1}><TinyMap i={i} /></Show>}>{(s) => <StateSign of={s().kind} tab />}</Show>
              </span>
              <Show when={props.tabs && usedWorkspaces().length > 1}>
                <span
                  class="ws-del"
                  role="button"
                  tabIndex={-1}
                  aria-label={`Delete ${workspace.titleOf(i)}`}
                  data-tip="Delete mosaic (chats stay)"
                  onClick={(e) => {
                    e.stopPropagation();
                    void mosaicActions.load().then((m) => m?.confirmDeleteMosaic(i));
                  }}
                  onDblClick={(e) => e.stopPropagation()}
                >
                  <Icon name="x" size={12} />
                </span>
              </Show>
            </button>
          );
        }}
      </For>
    </nav>
  );
}

/** Half a window has no room for tabs: the mosaic's name, and behind it the others and all of them. */
function MosaicPicker() {
  /** What is first to know of the others: the one on the screen says it itself. */
  const others = createMemo(() => firstState(usedWorkspaces().filter((i) => i !== workspace.active()).map(mosaicState)));
  const items = (): MenuItem[] => [
    ...usedWorkspaces().map((i): MenuItem => ({ label: workspace.titleOf(i), checked: i === workspace.active(), description: stateWords(mosaicState(i)) || undefined, onSelect: () => goToMosaic(i) })),
    { separator: true },
    { label: "All mosaics", icon: "workspaces", onSelect: openMosaics },
  ];
  return (
    <button type="button" class="ws-pill ws-pick" aria-haspopup="menu" aria-label={[`Mosaics: ${workspace.titleOf(workspace.active())}`, stateWords(others())].filter(Boolean).join(". ")} onClick={(e) => openMenu(e.currentTarget, items(), "bottom-start")}>
      <span class="ws-num ws-title">{workspace.titleOf(workspace.active())}</span>
      <StateSign of={others()?.kind} tab />
      <Icon name="chevronDown" size={12} />
    </button>
  );
}

/**
 * The one way to start something new: a click opens a new chat; the chevron
 * (or a right-click) opens the New menu (components/NewMenu.tsx). How the tiles
 * stand is in the mosaic's own menu, on the keyboard (Alt+Space) and in the palette.
 */
export function NewButton() {
  const more = (anchor: HTMLElement) => openNewMenu(anchor);
  return (
    <div class="tb-new" role="group" aria-label="New">
      <button
        type="button"
        class="tb-new-main"
        onClick={() => spawnTile("chat")}
        onContextMenu={(e) => {
          e.preventDefault();
          more(e.currentTarget.parentElement!);
        }}
        aria-label="New chat"
        data-tip="New chat"
        data-kbd={`${MOD} N`}
      >
        <Icon name="compose" size={16} />
        <span>New chat</span>
      </button>
      <button type="button" class="tb-new-more" aria-label="More new things" aria-haspopup="menu" data-tip="Private chat, note, web view…" onClick={(e) => more(e.currentTarget.parentElement!)}>
        <Icon name="chevronDown" size={13} />
      </button>
    </div>
  );
}

/** Slim bar above the tiles: named mosaic tabs and All mosaics at the left, New at the right. */
export function TopBar(props: { drawer: boolean; children: JSX.Element }) {
  // Its free middle shows the toasts (primitives.tsx), out of the tiles' way.
  let slot!: HTMLDivElement;
  let named = false;
  const hold = longPress(() => {
    named = true;
    toast({ level: "info", message: "All mosaics", timeout: 1600 });
  });
  onCleanup(() => setToastSlot((s) => (s === slot ? null : s)));
  /** On a touch screen one chat alone has no mosaic to speak of: its tab and the overview come with the second tile. */
  const mosaics = () => !touchUi() || usedWorkspaces().length > 1 || workspace.order().length > 1 || !!workspace.nameOf(workspace.active()) || workspace.localOf(workspace.active());
  return (
    <header class="topbar" classList={{ "drag-live": !!liveDrag() }}>
      <Show when={props.drawer}>
        <button type="button" class="tb-icon head-menu" aria-label="Open sidebar" data-tip="Sidebar" data-kbd={`${MOD} B`} onClick={() => setDrawerOpen(true)}>
          <Icon name="sidebar" size={17} />
        </button>
      </Show>
      <Show when={workspace.mode() === "tile" || touchUi()} fallback={<MosaicPicker />}>
        <Show when={mosaics()}>
          <WorkspaceStrip tabs />
          <button
            type="button"
            class="tb-icon tb-mosaics"
            aria-label="All mosaics"
            data-tip="All mosaics"
            data-kbd={touchUi() ? undefined : `${MOD} Tab`}
            onPointerDown={(e) => {
              named = false;
              hold.onPointerDown(e);
            }}
            onPointerMove={hold.onPointerMove}
            onPointerCancel={hold.onPointerCancel}
            onPointerUp={hold.onPointerUp}
            onContextMenu={(e) => { if (touchUi()) e.preventDefault(); }}
            onClick={(e) => { if (!named || !e.detail) openMosaics(); }}
          >
            <Icon name="workspaces" size={16} />
            <span>All mosaics</span>
          </button>
        </Show>
      </Show>
      <div
        class="tb-toasts"
        ref={(el) => {
          slot = el;
          setToastSlot(el);
        }}
      />
      <Offline />
      {props.children}
      <NotificationBell />
      <NewButton />
    </header>
  );
}
