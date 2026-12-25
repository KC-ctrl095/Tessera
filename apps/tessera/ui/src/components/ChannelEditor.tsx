import { For, Show, createMemo, createSignal } from "solid-js";
import "../styles/bot-editor.css";
import "../styles/ux-bot.css";
import { createChannel } from "../lib/botActions";
import { sendMessage } from "../lib/send";
import { state } from "../lib/store";
import { errorMessage, openBotEditor, setChannelEditor } from "../lib/ui";
import { holdUnsaved, leaveForm } from "../lib/unsaved";
import { plural } from "../lib/util";
import { readEarlierHelp } from "./bot/chatAccess";
import { BotAvatar, botColor } from "./bots";
import { Icon, Spinner } from "./icons";
import { Modal } from "./primitives";

/** New channel: a title, the bots taking part, and optionally what to start on. */
export function ChannelEditor(props: { members: string[] }) {
  const [title, setTitle] = createSignal("");
  const [kickoff, setKickoff] = createSignal("");
  const [members, setMembers] = createSignal<string[]>(props.members);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const selected = createMemo(() => state.bots.filter((b) => members().includes(b.id)));
  holdUnsaved(() => !!title().trim() || !!kickoff().trim() || members().join() !== props.members.join());
  const leave = (go = () => {}) => busy() || leaveForm(() => { setChannelEditor(null); go(); });
  const toggle = (id: string) => setMembers((l) => (l.includes(id) ? l.filter((x) => x !== id) : [...l, id]));

  const submit = async (e: Event) => {
    e.preventDefault();
    if (busy()) return;
    setError(null);
    const t = title().trim().replace(/^#/, "");
    if (!t) return setError("Give the channel a name.");
    if (!selected().length) return setError("Pick at least one bot.");
    if (state.sessions && Object.values(state.sessions).some((x) => x.info.kind === "channel" && !x.info.bot_id && !x.info.archived && x.info.title.toLowerCase() === t.toLowerCase()))
      return setError(`There's already a #${t}.`);
    setBusy(true);
    try {
      const info = await createChannel(t, selected().map((b) => b.id));
      const text = kickoff().trim();
      if (text) void sendMessage(info.id, { content: [{ type: "text", text }], files: [], delivery: "follow_up" });
      setChannelEditor(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal onClose={() => leave()} title="New channel" size="md" class="channel-editor">
      <form class="modal-body stack channel-body" onSubmit={submit}>
        <div class="channel-scroll">
          <fieldset class="channel-fields stack" disabled={busy()}>
            <label class="field">
              <span class="field-label">Name</span>
              <div class="be-handle">
                <span>#</span>
                <input value={title()} placeholder="launch-planning" autofocus onInput={(e) => setTitle(e.currentTarget.value)} aria-label="Channel name" />
              </div>
            </label>
            <div class="field">
              <span class="field-label">Who gets messages here?</span>
              <span class="field-help">{selected().length ? `${plural(selected().length, "bot", "bots")} selected` : "No bots selected"}. Pick who should take part.</span>
              <Show
                when={state.bots.length}
                fallback={
                  <button type="button" class="duty-empty" onClick={() => leave(openBotEditor)}>
                    <Icon name="bot" size={18} /> <span>No bots yet. <b>Create one first</b>.</span>
                  </button>
                }
              >
                <div class="member-grid">
                  <For each={state.bots}>
                    {(b) => (
                      <button
                        type="button"
                        class="member-card"
                        role="checkbox"
                        aria-checked={members().includes(b.id)}
                        classList={{ on: members().includes(b.id) }}
                        style={{ "--bot": botColor(b.color) }}
                        onClick={() => toggle(b.id)}
                      >
                        <BotAvatar bot={b} size={30} />
                        <span class="member-text">
                          <span class="strong">
                            {b.name} <span class="muted small mono">@{b.handle}</span>
                          </span>
                          <span class="muted small member-role">{b.role || "No role yet"}</span>
                          <Show when={members().includes(b.id)}>
                            <span class="field-help">{b.own_memory ? "Separate work memory" : "Reads and updates shared work memory"}</span>
                          </Show>
                        </span>
                        <span class="member-check">
                          <Show when={members().includes(b.id)}>
                            <Icon name="check" size={14} stroke={2.4} />
                          </Show>
                        </span>
                      </button>
                    )}
                  </For>
                  <button
                    type="button"
                    class="member-card member-new"
                    onClick={() => leave(openBotEditor)}
                  >
                    <span class="member-new-icon">
                      <Icon name="plus" size={16} />
                    </span>
                    <span class="member-text">
                      <span class="strong">New bot</span>
                      <span class="muted small member-role">Start from a template</span>
                    </span>
                  </button>
                </div>
              </Show>
            </div>
            <div class="channel-audience small">
              <p><strong>Who can read earlier posts?</strong> {readEarlierHelp}</p>
              <p class="muted">Each bot uses its own settings. A bot with shared work memory can save facts there for other chats to use.</p>
            </div>
            <label class="field">
              <span class="field-label">First message (optional)</span>
              <textarea
                class="input"
                rows={3}
                value={kickoff()}
                placeholder="What should they work on first? e.g. Plan Thursday's launch: @forge the build, @nova the schedule."
                onInput={(e) => setKickoff(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) void submit(e);
                }}
              />
              <span class="field-help">Posted to the selected bots when the channel opens. An @mention picks who replies, not who can read it.</span>
            </label>
          </fieldset>
        </div>
        <Show when={error()}>
          <div class="form-error" role="alert">{error()}</div>
        </Show>
        <div class="form-actions">
          <button type="button" class="btn btn-ghost" disabled={busy()} onClick={() => leave()}>
            Cancel
          </button>
          <button type="submit" class="btn btn-primary" disabled={busy() || !state.bots.length}>
            <Show when={busy()} fallback={<Icon name="hash" size={15} />}>
              <Spinner size={14} />
            </Show>
            {kickoff().trim() ? "Create and post" : "Create channel"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
