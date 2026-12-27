import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import type { Whiteboard } from "../../proto/Whiteboard";
import { BOARD_KIND, isQuestion, type BoardKind } from "../../lib/boards";
import { askedOf } from "../../lib/asked";
import { openAskPage, pageAdds } from "../../lib/boardControls";
import { cardShown } from "../../lib/cardKeys";
import { ensureBoardContent, isBusy, pendingAsks, state, type SessionState } from "../../lib/store";
import { argsObject } from "../../lib/tools";
import { openViewer } from "../../lib/viewer";
import { openBoard, paneShowingBoard, workspace } from "../../lib/workspace";
import { Icon, Tessellate } from "../icons";
import { AskedLine } from "./AnsweredLine";
import { onDemand } from "../../lib/onDemand";
import { boardOfCall, drawsInline, boardForVisual, placesOf, stillShowing } from "../../lib/visualCalls";
import { InlineWeb, webPage } from "./InlineWeb";
import { InlineVisual, VisualMoved } from "./InlineVisual";
import { SharedFileCall, sharedOf } from "../chat/FileCard";
import type { CallProps } from "./BoardCard";
import "../../styles/visuals.css";

/** The question itself (and its signature pad) loads when a board asks one. */
const askPanel = onDemand(() => import("./AskPanel"));

export function BoardCallCard(props: CallProps) {
  const result = () => props.session.results[props.callId];
  const inline = () => boardForVisual(props.session, props.callId, props.args, result());
  const args = () => argsObject(props.args);
  const page = () => {
    const r = result();
    if (!r || r.is_error || (args()?.action ?? "show") !== "show") return;
    const ref = boardOfCall(props.session.info.id, props.args, r.details);
    const b = ref && state.boards[ref.id];
    return b && b.session_id === props.session.info.id && webPage(b) ? b : undefined;
  };
  // While choices are asked on it, the question has them, and what the page says of each. Don't print them
  // twice. Keep unrelated context and other boards inline.
  const repeatedChoices = () => {
    const b = inline(), input = b?.ask?.input, content = b?.content;
    return input?.type === "choice" && content?.type === "markdown" && input.options.every(option => content.markdown.includes(option));
  };
  /** A `show` still being written that will be drawn here. */
  const drawing = () => !result() && drawsInline(props.args);
  // The next message may place this board after its opening paragraph.
  // Measure now, but don't flash a second copy above that paragraph first.
  const staging = () => isBusy(props.session.info) && inline()?.content.type === "html" && (!result() || stillShowing(props.session, props.callId));
  /** Where it goes (lib/visualPlaces.ts): here, in another place of this turn, or a line leading to its newer version. */
  const place = () => placesOf(props.session)().get(props.callId) ?? "draw";
  const title = () => inline()?.title ?? (argsObject(props.args)?.title as string | undefined) ?? "Visual";
  // While it waits it stands at the chat's end (ChatAsks).
  if (isQuestion(props.name, props.args)) return <For each={result() ? askedOf(props.name, props.args, result()!) : []}>{(q) => <AskedLine of={q} />}</For>;
  return (
    <Show when={!result()?.is_error}>
    <Show when={!sharedOf(result()?.details)} fallback={<SharedFileCall session={props.session} callId={props.callId} args={props.args} />}>
    <Show when={page()} fallback={<Show when={inline() || drawing()} fallback={<CallCard {...props} />}>
      <Show when={!repeatedChoices() && place() !== "none"}><Show when={place() === "draw" || !inline()} fallback={<VisualMoved board={inline()!} to={(place() as { to: string }).to} />}>
        <InlineVisual callId={props.callId} board={inline() ?? undefined} title={title()} drawing={props.preparing} staging={staging()} />
      </Show></Show>
    </Show>}>
      {b => <Show when={!b().ask}><InlineWeb board={b()} details={result()?.details} session={props.session.info.id} shape={props.pageShape} /></Show>}
    </Show>
    </Show>
    </Show>
  );
}

function CallCard(props: CallProps) {
  const result = () => props.session.results[props.callId];
  const ref = () => boardOfCall(props.session.info.id, props.args, result()?.details);
  const board = (): Whiteboard | undefined => (ref() ? state.boards[ref()!.id] : undefined);
  const [visible, setVisible] = createSignal(false);
  let observer: IntersectionObserver | undefined;
  const watch = (el: HTMLElement) => {
    observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    observer.observe(el);
  };
  onCleanup(() => observer?.disconnect());
  createEffect(() => {
    const b = board();
    if (visible() && b?.content_ref && b.content.type === "image") void ensureBoardContent(b.id).catch(() => {});
  });
  const kind = (): BoardKind | undefined => board()?.content.type ?? (ref()?.kind as BoardKind | undefined);
  const title = () => board()?.title ?? ref()?.title ?? (argsObject(props.args)?.title as string | undefined) ?? "Whiteboard";
  const pending = () => !result();
  const shown = () => (board() ? !!paneShowingBoard(board()!.id) : false);
  const onScreen = () => {
    const id = board() ? paneShowingBoard(board()!.id) : null;
    return !!id && workspace.paneWorkspace(id) === workspace.active();
  };
  const thumb = () => {
    const c = board()?.content;
    return c?.type === "image" && !board()?.content_ref ? `data:${c.mime};base64,${c.data}` : null;
  };
  const open = () => {
    const b = board();
    if (b) openBoard(b.id);
  };

  return (
    <>
      <button
        type="button"
        ref={watch}
        class="board-card"
        classList={{ gone: !!ref() && !board() && !pending() }}
        disabled={!board()}
        onClick={open}
        aria-label={board() ? `Open whiteboard “${title()}”` : title()}
      >
        {/* An image shows in full right below, so its card has the plain icon. */}
        <span class="board-card-art" aria-hidden="true">
          <Icon name={kind() ? BOARD_KIND[kind()!].icon : "board"} size={18} />
        </span>
        <span class="board-card-text">
          <span class="board-card-title">{title()}</span>
          <span class="board-card-meta">
            <Show when={pending() && !board()} fallback={<span>{kind() ? BOARD_KIND[kind()!].label : "Whiteboard"}</span>}>
              <Tessellate size={7} />
              <span>{props.preparing ? "Drawing the whiteboard…" : "Putting it up…"}</span>
            </Show>
            <Show when={board()?.ask}>
              <span class="needs-you">
                <i aria-hidden="true" />
                Needs you
              </span>
            </Show>
            <Show when={!board()?.ask && shown()}>
              <span class="dot-sep">·</span>
              <span>{onScreen() ? "On screen" : "In another mosaic"}</span>
            </Show>
            <Show when={ref() && !board() && !pending()}>
              <span class="dot-sep">·</span>
              <span>Deleted</span>
            </Show>
          </span>
        </span>
        <Show when={board()}>
          <span class="btn btn-sm board-card-open" aria-hidden="true">
            {onScreen() ? "Show" : "Open"}
          </span>
        </Show>
      </button>
      {/* A picture the agent shared is seen right here; a tap views it full size. */}
      <Show when={thumb()}>
        <button type="button" class="board-inline-image" aria-label={`View “${title()}”`} onClick={() => openViewer([{ src: thumb()!, alt: title() }])}>
          <img src={thumb()!} alt={title()} />
        </button>
      </Show>
    </>
  );
}

/**
 * The questions waiting in this chat, its helpers' too. One answered here stays, with what was pressed, until
 * its own line in the chat takes its place. While its page is open in a tile it is asked there, under the
 * page, and here it is one line.
 */
export function ChatAsks(props: { session: SessionState; paneId: string }) {
  const sid = () => props.session.info.id;
  /** Whether the answer has come back to the call since entry `seq`. */
  const told = (seq: number) => {
    const all = props.session.entries;
    for (let i = all.length; i-- && all[i].seq > seq;) {
      const e = all[i];
      if (e.kind === "tool_result" && /(?:board|browser|AskUserQuestion)$/.test(e.tool)) return true;
    }
    return false;
  };
  const ids = createMemo(() => {
    const open = pendingAsks(sid());
    // The next one of the same call comes in its place, and once the chat rests no line of it will come.
    const given = !isBusy(props.session.info) || open.some((b) => b.session_id === sid()) ? [] : Object.entries(state.answered).filter(([, a]) => a.board.session_id === sid() && !told(a.seq)).map(([id]) => id);
    return [...open.map((b) => b.ask!.id), ...given];
  });
  void askPanel.load();
  return (
    <For each={ids()}>
      {(id) => {
        const open = () => pendingAsks(sid()).find((b) => b.ask!.id === id);
        const [here, setHere] = createSignal(false);
        const inTile = () => {
          const pane = open() && paneShowingBoard(open()!.id);
          return !!pane && workspace.paneWorkspace(pane) === workspace.active() && workspace.mode() !== "mobile";
        };
        return (
          <Show when={open() ?? state.answered[id]?.board}>
            {(b) => (
              <div class="chat-ask">
                <Show
                  when={!inTile() || here()}
                  fallback={
                    <div class="need-card ask-pointer" ref={(el) => onMount(() => cardShown(props.paneId, el))}>
                      <p class="need-title"><Icon name="help" size={16} stroke={1.8} />{b().ask!.prompt}</p>
                      <div class="need-actions">
                        <button type="button" class="btn" onClick={() => openBoard(b().id)}>Show “{b().title}”</button>
                        <button type="button" class="btn btn-ghost" onClick={() => setHere(true)}>Answer here</button>
                      </div>
                    </div>
                  }
                >
                  <Show when={askPanel.get()}>
                    {(m) => {
                      const Ask = m().AskPanel;
                      return <>
                        <Show when={webPage(b())}><InlineWeb board={b()} /></Show>
                        <Ask board={b()} where="chat" paneId={props.paneId} sent={state.answered[id]?.answer} page={
                          <Show when={!webPage(b()) && pageAdds(b())}>
                            <button type="button" class="btn btn-ghost need-details" onClick={() => openAskPage(b())}>Open “{b().title}”</button>
                          </Show>
                        } />
                      </>;
                    }}
                  </Show>
                </Show>
              </div>
            )}
          </Show>
        );
      }}
    </For>
  );
}
