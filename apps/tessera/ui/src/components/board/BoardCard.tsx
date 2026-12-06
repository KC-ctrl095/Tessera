// Board transcript rows and questions are not part of an empty chat's first load.
import { Show } from "solid-js";
import { pendingAsks, state, type SessionState } from "../../lib/store";
import { argsObject } from "../../lib/tools";
import { onDemand } from "../../lib/onDemand";

const boardParts = onDemand(() => import("./BoardCards"));

/** Actions of the `whiteboard` tool that put a board on screen. */
export function showsBoard(args: unknown): boolean {
  const a = argsObject(args);
  const action = typeof a?.action === "string" ? a.action : "show";
  return action === "show" || action === "ask";
}

export type CallProps = { session: SessionState; callId: string; args: unknown; preparing?: boolean };

export function BoardCallCard(props: CallProps) {
  void boardParts.load();
  return <Show when={boardParts.get()}>{(part) => {
    const Card = part().BoardCallCard;
    return <Card {...props} />;
  }}</Show>;
}

export function ChatAsks(props: { session: SessionState }) {
  const has = () => pendingAsks(props.session.info.id).length > 0 || Object.values(state.answered).some((a) => a.session === props.session.info.id);
  return <Show when={has()}>{(() => {
    void boardParts.load();
    return <Show when={boardParts.get()}>{(part) => {
      const Asks = part().ChatAsks;
      return <Asks session={props.session} />;
    }}</Show>;
  })()}</Show>;
}
