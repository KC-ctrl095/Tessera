import { Show, createEffect, createSignal, onCleanup, untrack } from "solid-js";
import { waitOf, windowState } from "../../lib/chatState";
import { isBusy, type SessionState } from "../../lib/store";
import { saidHere } from "../../lib/told";
import { terseHead, usePane } from "../PaneContext";
import { StateHere } from "../StateLine";
import { childSessions } from "./SubagentGate";

/**
 * What this chat is doing, right over its message box, where the header has no room for it (phones, a foldable that is
 * shared): the sign, the words and the clock of its row in the list. Only while nothing else in the window says it. It
 * lies on room the page always keeps for it (chat.css): nothing moves when it comes or goes.
 */
export function ActivityLine(props: { session: SessionState; paneId: string }) {
  const pane = usePane(), info = () => props.session.info;
  const now = windowState(() => terseHead(pane) ? info().id : undefined);
  /** What it says is of its helpers, and their bar says it. */
  const helpers = () => { const wait = waitOf(info(), 0); return wait?.helpers && wait.words === now()!.words && childSessions(info().id).some((i) => !i.archived && isBusy(i)); };
  const said = () => saidHere(props.paneId, now()!.kind) || helpers();
  const [shown, setShown] = createSignal(false);
  createEffect(() => {
    if (!props.session.loaded) return;
    // (Out of sight nothing can be seen, so nothing is known: back in view the page has its say first.)
    if (!pane.visible() || !now() || said()) return setShown(false);
    if (untrack(shown)) return;
    // What says it may only just be coming: the line is not there for a blink.
    const timer = setTimeout(setShown, 400, true);
    onCleanup(() => clearTimeout(timer));
  });
  return <Show when={shown() && now()}>{(s) => <StateHere of={s()} info={info()} paneId={props.paneId} class="activity" />}</Show>;
}
