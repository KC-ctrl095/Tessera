// A bot's profile: who it is, what it knows (notes, memory, your profile),
// its duties, its recent chats and channels, who it talks to, and how to
// start. "Edit" switches the same modal to the editor.
import { For, Show, createMemo } from "solid-js";
import "../../styles/bot-editor.css";
import "../../styles/ux-bot.css";
import type { Bot } from "../../proto/Bot";
import { permissionInfo } from "../../lib/actions";
import { openNote } from "../../lib/notes";
import { jobOff, nextWords } from "../../lib/jobActions";
import { describeSchedule } from "../../lib/schedule";
import { botById, isBusy, modelLabel, state } from "../../lib/store";
import { openChannelEditor, setBotEditor } from "../../lib/ui";
import { plural } from "../../lib/util";
import { focusComposer, openBot, openSession, setDraft } from "../../lib/workspace";
import { when } from "../../lib/when";
import { BotAvatar, botColor, botKnowledge, botStarters, sessionLabel } from "../bots";
import { TOOL_PRESETS } from "./presets";
import { CHAT_ACCESS_CHOICES, CHAT_ACCESS_TITLE, chatAccessChoice, recallConfigured, supportsChatAccess } from "./chatAccess";
import { Icon, Tessellate } from "../icons";
import { Modal } from "../primitives";
import "../../styles/botkit.css";

const RECENT = 6;

export function BotProfile(props: { id: string; onEdit: (target?: string) => void }) {
  const b = (): Bot | undefined => botById(props.id);
  const close = () => setBotEditor(null);
  const notes = createMemo(() => botKnowledge(b()).map((id) => ({ id, note: state.notes[id] })));
  const duties = createMemo(() => state.jobs.filter((j) => j.bot_id === props.id).sort((x, y) => (x.next_run ?? Infinity) - (y.next_run ?? Infinity)));
  const chats = createMemo(() =>
    Object.values(state.sessions)
      .map((s) => s.info)
      .filter((i) => i.kind === "chat" && i.bot_id === props.id && !i.archived)
      .sort((x, y) => y.updated_at - x.updated_at),
  );
  const channels = createMemo(() =>
    Object.values(state.sessions)
      .map((s) => s.info)
      .filter((i) => i.kind === "channel" && !i.archived && (i.members.includes(props.id) || i.bot_id === props.id))
      .sort((x, y) => Number(!!x.bot_id) - Number(!!y.bot_id) || y.updated_at - x.updated_at),
  );
  const talksTo = createMemo(() => {
    const cm = b()?.can_message ?? [];
    if (cm.includes("*")) return "any";
    return cm.map((h) => state.bots.find((x) => x.handle === h || x.id === h)).filter((x): x is Bot => !!x);
  });

  const chat = (fresh: boolean, text?: string) => {
    close();
    const pane = openBot(props.id, { newPane: true, fresh });
    if (pane && text) {
      setDraft(pane, text);
      focusComposer(pane);
    }
  };

  return (
    <Show when={b()} fallback={<Modal onClose={close} title="Bot not found" size="md"><p class="modal-body muted">This bot was deleted.</p></Modal>}>
      {(bot) => (
        <Modal onClose={close} title={bot().name} size="lg" class="bot-profile" hideHeader>
          <div class="bp" style={{ "--bot": botColor(bot().color) }}>
            <header class="bp-head">
              <div class="bp-glow" />
              <BotAvatar bot={bot()} size={64} ring />
              <div class="bp-id">
                <h2 class="bp-name">{bot().name}</h2>
                <div class="bp-handle">@{bot().handle}</div>
                <p class="bp-role">{bot().role || "No role yet"}</p>
                <div class="bp-badges">
                  <span class="badge" classList={{ "badge-yolo": bot().permission === "auto" }}>
                    <Icon name={permissionInfo(bot().permission).icon} size={11} /> {permissionInfo(bot().permission).label}
                  </span>
                  <span class="badge">
                    <Icon name="wrench" size={11} /> {TOOL_PRESETS.find((t) => t.value === bot().tools)?.label ?? bot().tools}
                  </span>
                  <span class="badge">
                    <Icon name="cpu" size={11} /> {bot().model ? modelLabel(bot().model) : "Default model"}
                  </span>
                </div>
              </div>
              <button type="button" class="icon-btn bp-x" aria-label="Close" data-tip="Close" onClick={close}>
                <Icon name="x" />
              </button>
            </header>

            <div class="bp-actions">
              <button type="button" class="btn btn-primary" onClick={() => chat(false)}>
                <Icon name="chat" size={15} /> {chats().length ? "Continue chatting" : "Start chatting"}
              </button>
              <Show when={chats().length}>
                <button type="button" class="btn" onClick={() => chat(true)}>
                  <Icon name="compose" size={15} /> New chat
                </button>
              </Show>
              <button type="button" class="btn" onClick={() => props.onEdit()}>
                <Icon name="pencil" size={15} /> Edit
              </button>
              <button
                type="button"
                class="btn"
                onClick={() => {
                  close();
                  openChannelEditor([props.id]);
                }}
              >
                <Icon name="hash" size={15} /> New channel with {bot().name}
              </button>
            </div>

            <div class="bp-grid">
              <section class="bp-sec">
                <h3 class="be-h">
                  <Icon name="brain" size={16} /> What {bot().name} knows
                </h3>
                <div class="bp-facts">
                  <button type="button" class="bot-fold-toggle bp-access-link" onClick={() => props.onEdit("bot-chat-access")}>
                    <Icon name="search" size={16} />
                    <span class="bot-fold-text">
                      <span class="setting-title">{CHAT_ACCESS_TITLE}</span>
                      <span class="setting-help">
                        {CHAT_ACCESS_CHOICES.find((c) => c.value === chatAccessChoice(bot()))!.label}.
                        {recallConfigured(bot()) ? " Never private or internal chats." : " Looking back is off in Available tools."}
                        <Show when={!supportsChatAccess(state.server, bot())}> Tied to Separate memory on this server.</Show>
                      </span>
                    </span>
                    <span class="muted small">Edit</span>
                    <Icon name="chevronRight" size={14} />
                  </button>
                  <p class="muted small">{bot().own_memory ? "Keeps its own work memory." : "Can read and update shared work memory."}</p>
                  <p class="muted small">{bot().share_user_profile ? "Can read and update your shared profile." : "Uses its own profile, not your shared one."}</p>
                </div>
                <Show
                  when={notes().length}
                  fallback={
                    <button type="button" class="duty-empty" onClick={() => props.onEdit("bot-knowledge")}>
                      <Icon name="note" size={18} />
                      <span>
                        No linked notes. <b>Link notes</b> in the editor.
                      </span>
                    </button>
                  }
                >
                  <ul class="bp-list">
                    <For each={notes()}>
                      {(n) => (
                        <li>
                          <button
                            type="button"
                            class="bp-row"
                            disabled={!n.note}
                            onClick={() => {
                              close();
                              openNote(n.id, { newPane: true });
                            }}
                          >
                            <Icon name="note" size={14} />
                            <span class="bp-row-title">{n.note ? n.note.title || "Untitled note" : "A deleted note"}</span>
                            <Show when={n.note}>
                              <span class="bp-row-meta">{when(n.note!.updated_at)}</span>
                            </Show>
                          </button>
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
              </section>

              <section class="bp-sec">
                <h3 class="be-h">
                  <Icon name="clock" size={16} /> Scheduled tasks
                </h3>
                <Show
                  when={duties().length}
                  fallback={
                    <button type="button" class="duty-empty" onClick={() => props.onEdit("bot-tasks")}>
                      <Icon name="calendar" size={18} />
                      <span>
                        No scheduled tasks. <b>Add one</b> in the editor.
                      </span>
                    </button>
                  }
                >
                  <ul class="bp-list">
                    <For each={duties()}>
                      {(j) => (
                        <li>
                          <button
                            type="button"
                            class="bp-row"
                            classList={{ paused: !j.enabled }}
                            onClick={() => {
                              if (j.last_session) {
                                close();
                                openSession(j.last_session, { newPane: true });
                              } else props.onEdit("bot-tasks");
                            }}
                            title={j.prompt}
                          >
                            <Icon name="clock" size={14} />
                            <span class="bp-row-title">{j.name}</span>
                            <span class="bp-row-meta">{[describeSchedule(j.schedule), !j.enabled ? jobOff(j) : nextWords(j) && `next ${nextWords(j)}`].filter(Boolean).join(" · ")}</span>
                          </button>
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
              </section>

              <section class="bp-sec">
                <details class="bp-history bot-detail">
                  <summary>{plural(chats().length, "chat", "chats")} · {plural(channels().length, "channel", "channels")} <Icon name="chevronRight" size={13} /></summary>
                <Show when={chats().length || channels().length} fallback={<p class="muted small">No chats yet.</p>}>
                  <ul class="bp-list">
                    <For each={chats().slice(0, RECENT)}>
                      {(i) => (
                        <li>
                          <button
                            type="button"
                            class="bp-row"
                            onClick={() => {
                              close();
                              openSession(i.id, { newPane: true });
                            }}
                          >
                            <Icon name="chat" size={14} />
                            <span class="bp-row-title">{sessionLabel(i)}</span>
                            <Show when={isBusy(i)} fallback={<span class="bp-row-meta">{when(i.updated_at)}</span>}>
                              <Tessellate size={8} label="Working" />
                            </Show>
                          </button>
                        </li>
                      )}
                    </For>
                    <For each={channels()}>
                      {(i) => (
                        <li>
                          <button
                            type="button"
                            class="bp-row"
                            onClick={() => {
                              close();
                              openSession(i.id, { newPane: true });
                            }}
                          >
                            <Icon name={i.bot_id ? "lock" : "hash"} size={14} />
                            <span class="bp-row-title">{sessionLabel(i)}</span>
                            <span class="bp-row-meta">{when(i.updated_at)}</span>
                          </button>
                        </li>
                      )}
                    </For>
                  </ul>
                  <Show when={chats().length > RECENT}>
                    <p class="muted small">{plural(chats().length - RECENT, "older chat", "older chats")} in the sidebar.</p>
                  </Show>
                </Show>
                </details>
              </section>

              <section class="bp-sec">
                <Show when={botStarters(bot()).length}>
                  <h3 class="be-h">
                    <Icon name="chat" size={16} /> Try asking
                  </h3>
                  <div class="bp-starters">
                    <For each={botStarters(bot()).slice(0, 4)}>
                      {(text) => (
                        <button type="button" class="suggestion" onClick={() => chat(true, text)}>
                          <span>{text}</span>
                        </button>
                      )}
                    </For>
                  </div>
                </Show>
                <Show when={talksTo() === "any" || (talksTo() as Bot[]).length}>
                  <p class="muted small bp-talks">
                    <Icon name="at" size={13} />{" "}
                    {talksTo() === "any" ? "Can message any bot privately." : `Can message ${(talksTo() as Bot[]).map((x) => x.name).join(", ")} privately.`}
                  </p>
                </Show>
              </section>
            </div>
          </div>
        </Modal>
      )}
    </Show>
  );
}
