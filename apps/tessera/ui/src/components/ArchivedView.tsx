// Archived chats: put away, not deleted. A list of their own, opened from More in the sidebar and
// from the palette. A tap opens a chat as it is; restore it, or delete it for good.
import { For, Show, createMemo, createSignal } from "solid-js";
import "../styles/settings.css";
import type { SessionInfo } from "../proto/SessionInfo";
import { deleteSession, setArchived } from "../lib/actions";
import { nameRank } from "../lib/search";
import { chatInfo, refreshArchived, state } from "../lib/store";
import { setArchivedOpen } from "../lib/ui";
import { touchUi } from "../lib/util";
import { openSession, workspace } from "../lib/workspace";
import { when } from "../lib/when";
import { sessionLabel } from "./bots";
import { Icon } from "./icons";
import { Modal, wentAway } from "./primitives";
import { Snippet } from "./Snippet";
import { LoadingBlock } from "./settings/kit";

export function ArchivedView() {
  const [q, setQ] = createSignal("");
  const [error, setError] = createSignal<unknown>(null);
  if (!state.archived) void refreshArchived().catch(setError);
  // Rows stay where they are while this is open. One that is restored goes, and its neighbour comes up under the finger:
  // a second press there restores nothing.
  const rows = createMemo<string[]>((was) => {
    const now = (state.archived ?? []).filter((s) => !s.private).sort((a, b) => b.updated_at - a.updated_at).map((s) => s.id);
    return [...now.filter((id) => !was.includes(id)), ...was.filter((id) => chatInfo(id)?.archived)];
  }, []);
  const list = createMemo(() => {
    const needle = q().trim();
    const fits = (s?: SessionInfo) => !!s && (nameRank(sessionLabel(s), needle) || nameRank(s.preview, needle));
    return needle ? rows().filter((id) => fits(chatInfo(id))) : rows();
  });
  const open = (id: string) => {
    openSession(id, { newPane: workspace.mode() !== "mobile" });
    setArchivedOpen(false);
  };
  return (
    <Modal onClose={() => setArchivedOpen(false)} title="Archived chats" size="lg" class="archived-view" initialFocus={touchUi() ? ".modal-close" : undefined}>
      <div class="modal-body stack">
        <Show when={state.archived} fallback={<LoadingBlock error={error()} />}>
          <Show when={rows().length} fallback={<p class="muted">Nothing archived.</p>}>
            <label class="sb-search">
              <Icon name="search" size={15} />
              <input type="search" placeholder="Search archived chats" value={q()} onInput={(e) => setQ(e.currentTarget.value)} aria-label="Search archived chats" />
            </label>
            <Show when={list().length} fallback={<p class="muted">No archived chat matches “{q()}”.</p>}>
              <ul class="archived-list">
                <For each={list()}>
                  {(id) => (
                    <Show when={chatInfo(id)}>{(s) => (
                      <li class="archived-row">
                        <button type="button" class="archived-main" onClick={() => open(id)}>
                          <span class="archived-title"><Snippet text={sessionLabel(s())} query={q()} raw /></span>
                          <span class="archived-meta">
                            {when(s().updated_at)}
                            <Show when={s().preview}> · <Snippet text={s().preview} query={q()} /></Show>
                          </span>
                        </button>
                        <button type="button" class="archived-back" aria-label={`Restore ${sessionLabel(s())}`} onClick={() => void setArchived(id, false).then(wentAway)}>Restore</button>
                        <button type="button" class="icon-btn danger" aria-label={`Delete ${sessionLabel(s())}`} data-tip="Delete for good" onClick={() => void deleteSession(id)}>
                          <Icon name="trash" size={15} />
                        </button>
                      </li>
                    )}</Show>
                  )}
                </For>
              </ul>
            </Show>
          </Show>
        </Show>
      </div>
    </Modal>
  );
}
