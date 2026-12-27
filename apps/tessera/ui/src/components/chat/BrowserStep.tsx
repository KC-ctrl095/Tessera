// What a step of the agent's browser has beside its line: a small picture of the page, "Watch", and the way to its tile.
import { Show, createMemo, createSignal } from "solid-js";
import { watchTab, watchedBoard } from "../../lib/boards";
import { state, type SessionState } from "../../lib/store";
import { argsObject } from "../../lib/tools";
import type { StepItem } from "../../lib/transcript";
import { openBoard, paneShowingBoard, workspace } from "../../lib/workspace";
import { Icon } from "../icons";
import { toolView, type ToolView } from "./ToolCard";

/** Behind the line of one step. */
export function BrowserStep(props: { session: SessionState; view: ToolView; open: boolean; toggle: () => void }) {
  // Only the chat's latest browser step offers its tile (one button, not one per step).
  const latest = () => props.open || lastBrowserCall(props.session) === props.view.id;
  const tile = createMemo(() => (latest() ? browserBoard(props.session, props.view) : null));
  return <>
    <Show when={browserStepDetails(props.view.result?.details)?.tab}>
      <BrowserPeek session={props.session} callId={props.view.id} always={props.open} onThumb={props.toggle} />
    </Show>
    {/* The browser's tab is a tile: one tap to see it (or what the agent is doing there). */}
    <Show when={tile() && !tile()!.onScreen}>
      <ShowTile id={tile()!.id} />
    </Show>
  </>;
}

/** The page as an opened step left it. */
export function BrowserShot(props: { view: ToolView }) {
  return (
    <Show when={browserStepDetails(props.view.result?.details)?.shot}>
      {(shot) => (
        <div class="tool-images">
          <img class="tool-shot" src={`data:${shot().mime};base64,${shot().data}`} alt="The page after this step" />
        </div>
      )}
    </Show>
  );
}

/** Behind the line of a folded run: what its latest step has that finished in a tab, if one did. */
export function BrowserRun(props: { session: SessionState; items: StepItem[]; open: () => void }) {
  const browsed = createMemo(() => {
    for (let i = props.items.length - 1; i >= 0; i--) {
      const it = props.items[i];
      if (it.k === "tool" && /^browser$/i.test(it.call.name) && browserStepDetails(props.session.results[it.call.id]?.details)?.tab) return it.call.id;
    }
    return null;
  });
  return <Show when={browsed()}>{(id) => <BrowserPeek session={props.session} callId={id()} tile onThumb={props.open} />}</Show>;
}

/**
 * A browser step's small picture of the page and, on the chat's latest step
 * that finished in a background tab (or `always`), "Watch": the tab becomes
 * a web view of yours, opened where you are. The picture watches too, or
 * calls `onThumb` where there is nothing to watch.
 */
function BrowserPeek(props: { session: SessionState; callId: string; always?: boolean; tile?: boolean; onThumb?: () => void }) {
  const view = () => toolView(props.session, props.callId, "browser", {});
  const st = createMemo(() => browserStepDetails(props.session.results[props.callId]?.details));
  // `tile` (a folded run): its web view, once there is one, comes back from here too.
  const board = createMemo(() => (props.tile && lastBrowserCall(props.session, true) === props.callId ? browserBoard(props.session, view()) : null));
  // Stays on the latest finished step while the next one runs (no flicker between steps).
  const canWatch = () =>
    !props.session.info.private && !!st()?.tab && (props.always || lastBrowserCall(props.session, true) === props.callId) && !browserBoard(props.session, view());
  const [busy, setBusy] = createSignal(false);
  const watch = async () => {
    const d = st();
    if (!d?.tab || busy()) return;
    setBusy(true);
    try {
      await watchTab(props.session.info.id, d.tab, d.url ? { url: d.url, title: d.title } : undefined);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Show when={st()?.shot}>
        {(shot) => (
          <button
            type="button"
            class="tool-thumb"
            aria-label={canWatch() ? "Watch the page live" : "What the page looked like"}
            data-tip={canWatch() ? "Watch live" : undefined}
            onClick={() => (canWatch() ? void watch() : props.onThumb?.())}
          >
            <img src={`data:${shot().mime};base64,${shot().data}`} alt="" />
          </button>
        )}
      </Show>
      <Show when={canWatch()}>
        {/* On narrow rows only the eye shows (the label goes, see .tool-show-label). */}
        <button type="button" class="tool-show tool-watch" aria-label="Watch" data-tip="Watch the page live" disabled={busy()} onClick={() => void watch()}>
          <Icon name="eye" size={12} />
          <span class="tool-show-label">Watch</span>
        </button>
      </Show>
      <Show when={board() && !board()!.onScreen}>
        <ShowTile id={board()!.id} />
      </Show>
    </>
  );
}

/** "Show tile" for a browser step's web view (just the globe on narrow rows). */
function ShowTile(props: { id: string }) {
  return (
    <button type="button" class="tool-show" aria-label="Show tile" data-tip="Show its tile" onClick={() => openBoard(props.id)}>
      <Icon name="globe" size={12} />
      <span class="tool-show-label">Show tile</span>
    </button>
  );
}

/** What a browser step's result says about its tab (`details`). */
function browserStepDetails(details: unknown): { tab?: string; boardId?: string; url?: string; title?: string; shot?: { mime: string; data: string } } | null {
  const d = details as Record<string, unknown> | null | undefined;
  if (!d || typeof d !== "object") return null;
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const shot = d.shot as { mime?: unknown; data?: unknown } | undefined;
  return {
    tab: str(d.tab),
    boardId: str(d.board_id),
    url: str(d.url),
    title: str(d.title),
    shot: shot && typeof shot.mime === "string" && typeof shot.data === "string" ? { mime: shot.mime, data: shot.data } : undefined,
  };
}

/**
 * The web view a browser step happened in: the one its result names (or the
 * one its background tab became when you watched it), else (older results
 * that don't say) the chat's web view showing the address it opened, else
 * the chat's latest. A step in a background tab has none.
 */
function browserBoard(session: SessionState, view: ToolView): { id: string; onScreen: boolean } | null {
  const d = (view.result?.details ?? null) as Record<string, unknown> | null;
  const named = (typeof d?.board_id === "string" && d.board_id) || (d?.board && typeof (d.board as { id?: unknown }).id === "string" ? (d.board as { id: string }).id : "") || (typeof d?.tab === "string" ? watchedBoard(d.tab) ?? "" : "");
  if (!named && typeof d?.tab === "string") return null;
  const mine = Object.values(state.boards).filter((b) => (b.content.type === "url" || b.content.type === "local") && b.session_id === session.info.id);
  const args = argsObject(view.args);
  const url = typeof args?.url === "string" ? args.url : "";
  const b =
    (named && state.boards[named]) ||
    (url && mine.find((x) => x.content.type === "url" && x.content.url.replace(/\/$/, "") === url.replace(/\/$/, ""))) ||
    mine.sort((x, y) => y.updated_at - x.updated_at)[0];
  if (!b) return null;
  const pane = paneShowingBoard(b.id);
  return { id: b.id, onScreen: !!pane && workspace.paneWorkspace(pane) === workspace.active() };
}

/** The id of the chat's most recent browser step (`done`: the latest that finished in a tab). */
function lastBrowserCall(session: SessionState, done = false): string | null {
  const ok = (id: string) => !done || typeof (session.results[id]?.details as { tab?: unknown } | null | undefined)?.tab === "string";
  const live = session.streaming?.content;
  if (live) for (let i = live.length - 1; i >= 0; i--) {
    const p = live[i];
    if (p.type === "tool_call" && /^browser$/i.test(p.name) && ok(p.id)) return p.id;
  }
  for (let i = session.entries.length - 1; i >= 0; i--) {
    const e = session.entries[i];
    if (e.kind !== "assistant") continue;
    for (let j = e.content.length - 1; j >= 0; j--) {
      const p = e.content[j];
      if (p.type === "tool_call" && /^browser$/i.test(p.name) && ok(p.id)) return p.id;
    }
  }
  return null;
}
