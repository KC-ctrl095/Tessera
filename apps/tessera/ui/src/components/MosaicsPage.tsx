// All mosaics, as a page of their own on every screen: each mosaic a big
// card drawn as its tiles (titles, avatars, board kinds, what's working), to
// click or tap and go into. The one on the screen has the accent's edge, and
// nothing else says so. A double click on a name (or F2) renames; right-click
// or long-press a card (or its ⋯) for its options: rename, keep it on this
// device, delete (and on phones and foldables, its tiles as cards). The level
// above a mosaic's tile overview (MosaicOverview.tsx); keys in lib/mosaicsPage.ts.
import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { mosaicMenuItems, renameMosaic } from "../lib/mosaicActions";
import { setOverviewOpen } from "../lib/ui";
import { closeMosaics, mosaicsOrder, pickMosaic, pointerHeld, selected, setSelected } from "../lib/mosaicsPage";
import { touchUi } from "../lib/util";
import { stateWords } from "../lib/chatState";
import { firstFreeWorkspace, mosaicState, newWorkspace, workspace, type Rect } from "../lib/workspace";
import { BotAvatar } from "./bots";
import { Icon } from "./icons";
import { paneCard } from "./paneCard";
import { longPress, openMenu, useBackToClose } from "./primitives";
import { StateSign } from "./StateLine";

export function MosaicsPage() {
  const order = mosaicsOrder;
  let grid!: HTMLDivElement;
  // Previews take the shape of the tiles' own area on wide screens; a steady 4:3 on phones and foldables.
  const aspect = createMemo(() => {
    if (workspace.mode() !== "tile") return 4 / 3;
    const a = workspace.areaSize();
    return Math.min(1.9, Math.max(1.25, a.w / Math.max(1, a.h)));
  });

  onMount(() => {
    onCleanup(useBackToClose(closeMosaics));
    // Keys belong to the page now (and on phones the keyboard goes away).
    (document.activeElement as HTMLElement | null)?.blur?.();
  });
  // The selected card has the focus (and is scrolled into view).
  createEffect(() => {
    const k = selected();
    const el = grid?.querySelectorAll<HTMLElement>(".mz-card")[k];
    if (!el) return;
    if (!touchUi()) el.focus({ preventScroll: true });
    el.scrollIntoView({ block: "nearest" });
  });

  const cardMenu = (i: number, at: HTMLElement | { x: number; y: number }) => {
    const items = mosaicMenuItems(i, () => pickMosaic(i));
    // Phones and foldables: its tiles as cards, to rearrange, move or close (the overview).
    if (workspace.mode() !== "tile")
      items.splice(2, 0, {
        label: "Tiles…",
        icon: "mosaic",
        description: "Rearrange, move or close them",
        onSelect: () => {
          pickMosaic(i);
          setOverviewOpen(true);
        },
      });
    openMenu(at, items, "bottom-end");
  };
  // Opened by a long-press, the finger lifting would "click" whatever is now
  // under it (a card, the + button): only clicks that started on the page count.
  let armed = !pointerHeld();
  let root!: HTMLDivElement;
  onMount(() => {
    const guard = (e: MouseEvent) => {
      if (armed) return;
      e.preventDefault();
      e.stopPropagation();
    };
    root.addEventListener("click", guard, true);
    onCleanup(() => root.removeEventListener("click", guard, true));
  });
  const newMosaic = () => {
    closeMosaics();
    newWorkspace();
  };
  // The first click on a name waits a moment for the second: that one renames.
  let into: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(into));
  // One size for every preview: how much of a chat's last words fits its tile is reckoned from it.
  const [width, setWidth] = createSignal(0);
  onMount(() => {
    const ro = new ResizeObserver(() => setWidth(grid.querySelector<HTMLElement>(".mz-preview")?.offsetWidth ?? 0));
    ro.observe(grid);
    onCleanup(() => ro.disconnect());
  });

  return (
    <div ref={root} class="overview mosaics-page" role="dialog" aria-modal="true" aria-label="All mosaics" onPointerDown={() => (armed = true)}>
      <header class="overview-head">
        <button type="button" class="icon-btn" aria-label="Back" data-tip="Back" data-kbd={touchUi() ? undefined : "Esc"} onClick={closeMosaics}>
          <Icon name="arrowLeft" size={18} />
        </button>
        <div class="overview-title">
          <span class="overview-name">All mosaics</span>
          <span class="overview-num">{order().length}</span>
        </div>
        <span class="spacer" />
        <Show when={firstFreeWorkspace() >= 0}>
          <button type="button" class="btn" onClick={newMosaic}>
            <Icon name="plus" size={14} /> New mosaic
          </button>
        </Show>
      </header>

      <div class="mosaics-grid" ref={grid} style={{ "--n": order().length }} role="listbox" aria-label="Mosaics">
        <For each={order()}>
          {(i, k) => {
            const tiles = () => workspace.orderOf(i);
            const current = () => i === workspace.active();
            const now = createMemo(() => mosaicState(i));
            const title = () => workspace.titleOf(i);
            return (
              <div
                class="mz-card"
                role="option"
                tabIndex={selected() === k() ? 0 : -1}
                data-ws={i}
                aria-selected={selected() === k()}
                aria-label={`${title()}${workspace.localOf(i) ? ", only on this device" : ""}: ${tiles().length} tile${tiles().length === 1 ? "" : "s"}${current() ? ", on screen" : ""}${now() ? `. ${stateWords(now())}` : ""}`}
                classList={{ current: current(), news: now()?.kind === "done" }}
                onPointerEnter={(e) => {
                  if (e.pointerType === "mouse") setSelected(k());
                }}
                onClick={(e) => {
                  const t = e.target as HTMLElement;
                  if (t.closest(".mz-more")) return;
                  clearTimeout(into);
                  if (t.closest(".mz-name") && !touchUi()) into = setTimeout(() => pickMosaic(i), 260);
                  else pickMosaic(i);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  cardMenu(i, { x: e.clientX, y: e.clientY });
                }}
                {...longPress((x, y) => cardMenu(i, { x, y }))}
              >
                <div class="mz-head">
                  <span
                    class="mz-name"
                    onDblClick={() => {
                      if (touchUi()) return;
                      clearTimeout(into);
                      void renameMosaic(i);
                    }}
                  >
                    {title()}
                  </span>
                  <Show when={workspace.localOf(i)}>
                    <span class="mz-lock" data-tip="Only on this device">
                      <Icon name="lock" size={12} />
                    </span>
                  </Show>
                  <span class="mz-meta">
                    <StateSign of={now()?.kind} tab />
                    <span>{tiles().length ? `${tiles().length} tile${tiles().length === 1 ? "" : "s"}` : "Empty"}</span>
                  </span>
                  <button
                    type="button"
                    class="icon-btn sm mz-more"
                    tabIndex={-1}
                    aria-label={`Options for ${title()}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      cardMenu(i, e.currentTarget);
                    }}
                  >
                    <Icon name="more" size={16} />
                  </button>
                </div>
                <MosaicPreview index={i} aspect={aspect()} width={width()} />
              </div>
            );
          }}
        </For>
      </div>
    </div>
  );
}

/** A mosaic drawn small: its tiles where they sit, each with its avatar or kind, title and latest words. */
export function MosaicPreview(props: { index: number; aspect: number; width: number }) {
  const geo = createMemo(() => workspace.geometryOf(props.index, workspace.mode() === "tile" ? workspace.areaSize() : { w: 1000 * props.aspect, h: 1000 }));
  const monocle = () => workspace.layoutOf(props.index) === "monocle" && workspace.orderOf(props.index).length > 1;
  const rects = createMemo((): [string, Rect][] => {
    // Only tiles that exist are drawn (and only they took room in `geo`).
    const order = workspace.orderOf(props.index).filter((id) => geo().panes.has(id));
    const f = workspace.focusedOf(props.index);
    // One tile at a time (monocle): the one in front stands for them all.
    if (monocle()) return [[f && order.includes(f) ? f : order[0], { x: 0, y: 0, w: 1, h: 1 }]];
    return order.map((id) => [id, geo().panes.get(id) ?? { x: 0, y: 0, w: 1, h: 1 }] as [string, Rect]);
  });
  return (
    <div class="mz-preview" style={{ "aspect-ratio": String(props.aspect) }}>
      <Show when={workspace.orderOf(props.index).length} fallback={<span class="mz-empty">Empty</span>}>
        <For each={rects()}>{([id, r]) => <PreviewTile id={id} rect={r} height={(props.width / props.aspect) * r.h} />}</For>
        <Show when={monocle()}>
          <span class="mz-more-tiles">+{workspace.orderOf(props.index).length - 1}</span>
        </Show>
      </Show>
    </div>
  );
}

function PreviewTile(props: { id: string; rect: Rect; height: number }) {
  const card = createMemo(() => paneCard(props.id));
  const g = 2; // px of grout between tiles
  /** Whole lines under its sign (see .mz-tile), so that cut words end in dots. None: its name stands beside the sign. */
  const lines = () => (props.height ? Math.max(0, Math.floor((props.height - 2 * g - 14 - 14 - 4) / 16)) : 1);
  /** What it asks, where there is room for more than its name. */
  const asks = () => (card().now?.kind === "needs" && lines() > 1 ? card().now!.words : "");
  const named = () => Math.min(asks() ? (lines() > 3 ? 2 : 1) : 3, lines() || 1);
  const name = () => <div class="mz-tile-text mz-tile-title" style={{ "-webkit-line-clamp": String(named()) }}>{card().title}</div>;
  return (
    <div
      class="mz-tile"
      classList={{ "is-private": card().priv, "is-board": card().shown, news: card().now?.kind === "done", flat: !lines() }}
      style={{
        left: `calc(${props.rect.x * 100}% + ${g}px)`,
        top: `calc(${props.rect.y * 100}% + ${g}px)`,
        width: `calc(${props.rect.w * 100}% - ${g * 2}px)`,
        height: `calc(${props.rect.h * 100}% - ${g * 2}px)`,
      }}
    >
      <div class="mz-tile-top">
        <Show when={lines()} fallback={name()}>
          <Show when={card().bot} fallback={<Icon name={card().icon} size={12} />}>
            <BotAvatar bot={card().bot} size={14} />
          </Show>
        </Show>
        <StateSign of={card().now?.kind} tab />
      </div>
      <Show when={lines()}>{name()}</Show>
      <Show when={asks()}>{(words) => <div class="mz-tile-text" style={{ "-webkit-line-clamp": String(lines() - named()) }}>{words()}</div>}</Show>
    </div>
  );
}
