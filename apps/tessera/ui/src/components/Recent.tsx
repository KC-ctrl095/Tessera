// The last chats, to go on with one: on a phone's start page and in a new tile.
import { For, Show, createMemo, on } from "solid-js";
import type { SessionInfo } from "../proto/SessionInfo";
import { chatState, stateWords } from "../lib/chatState";
import { allNeeds, chatInfo, needsYou, state } from "../lib/store";
import { when } from "../lib/when";
import { paneShowing } from "../lib/workspace";
import { sessionLabel } from "./bots";
import { StateLine, sinceWords } from "./StateLine";

/** The `max` last chats, newest first; `closed`: only those no tile shows. Before them all that wait for the person,
    however many. They keep their places and their number while `shown` stays the same (nothing may move under a finger):
    one that begins to wait meanwhile takes the place of the last that doesn't. */
export const recentChats = (max: number, closed = true, shown: () => unknown = () => 0) => {
  const waits = () => allNeeds().filter((i) => !(closed && paneShowing(i.id)));
  const picked = createMemo(on([shown, () => state.sessionsLoaded, () => Math.min(max, Object.keys(state.sessions).length)], () => {
    const first = waits();
    return first.concat(
      Object.values(state.sessions)
        .map((s) => s.info)
        .filter((i) => (i.kind === "chat" || i.kind === "channel") && !i.archived && !i.private && !(closed && paneShowing(i.id)) && !needsYou(i.id))
        .sort((a, b) => b.updated_at - a.updated_at)
        .slice(0, Math.max(0, max - first.length)),
    ).map((i) => i.id);
  }));
  return createMemo(() => {
    const rows = picked().filter((id) => chatInfo(id));
    for (const { id } of waits()) if (!rows.includes(id)) rows.splice(rows.map(needsYou).lastIndexOf(false), 1, id);
    return rows.map((id) => chatInfo(id)!);
  });
};

/** One row each, as in the list: its name, and under it what it needs or does, else at its end when something last happened. */
export function Recent(props: { chats: SessionInfo[]; open: (id: string) => void }) {
  return (
    <section class="recent">
      <h3>Jump back in</h3>
      <For each={props.chats}>
        {(i) => {
          const now = createMemo(() => chatState(i.id));
          return (
            <button type="button" class="recent-row" classList={{ says: !!now(), news: now()?.kind === "done" }} aria-label={[sessionLabel(i), stateWords(now()), sinceWords(now()) || when(i.updated_at)].filter(Boolean).join(", ")} onClick={() => props.open(i.id)}>
              <span class="srow-text">
                <span class="srow-name">
                  <span class="srow-title">{sessionLabel(i)}</span>
                  <Show when={!now()}><span class="srow-meta">{when(i.updated_at)}</span></Show>
                </span>
                <Show when={now()}>{(s) => <StateLine of={s()} />}</Show>
              </span>
            </button>
          );
        }}
      </For>
    </section>
  );
}
