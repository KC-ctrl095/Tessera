// Board transcript rows and questions are not part of an empty chat's first load.
import { Show, untrack } from "solid-js";
import { pendingAsks, state, type SessionState } from "../../lib/store";
import { argsObject } from "../../lib/tools";
import { onDemand } from "../../lib/onDemand";
import { metered } from "../../lib/networkCost";

const boardParts = onDemand(() => import("./BoardCards"));

/** Actions of the `whiteboard` tool that put a board on screen. */
export function showsBoard(args: unknown): boolean {
  const a = argsObject(args);
  const action = typeof a?.action === "string" ? a.action : "show";
  return action === "show" || action === "ask";
}

export type CallProps = { session: SessionState; callId: string; name: string; args: unknown; preparing?: boolean; pageShape?: string | null };

export function BoardCallCard(props: CallProps) {
  void boardParts.load();
  // The answer can already be on screen when BoardCards finishes loading.
  // Reserve the page from its result, before that first paint.
  let shape: string | null | undefined;
  const reserve = () => {
    const r = props.session.results[props.callId];
    const d = r?.details as { action?: string; board?: { kind?: string }; preview?: { width: number; height: number } } | undefined;
    if (!d || r.is_error || !(d.action === "show" || d.board?.kind === "url" || d.board?.kind === "local")) return;
    const p = d.preview;
    if (shape === undefined) shape = p && p.width > 0 && p.height > 0 && !untrack(metered) ? `${p.width} / ${p.height}` : null;
    return <div class="page-slot" aria-busy="true"><div style={{ "aspect-ratio": shape ?? undefined }} /></div>;
  };
  return <Show when={boardParts.get()} fallback={reserve()}>{(part) => {
    const Card = part().BoardCallCard;
    return <Card {...props} pageShape={shape} />;
  }}</Show>;
}

export function ChatAsks(props: { session: SessionState; paneId: string }) {
  const has = () => pendingAsks(props.session.info.id).length > 0 || Object.values(state.answered).some((a) => a.board.session_id === props.session.info.id);
  return <Show when={has()}>{(() => {
    void boardParts.load();
    return <Show when={boardParts.get()}>{(part) => {
      const Asks = part().ChatAsks;
      return <Asks {...props} />;
    }}</Show>;
  })()}</Show>;
}
