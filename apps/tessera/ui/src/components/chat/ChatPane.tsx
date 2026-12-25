import { For, Match, Show, Suspense, Switch, createEffect, createMemo, createSignal, lazy, on, onCleanup } from "solid-js";
import { Dynamic } from "solid-js/web";
import { connectionGeneration } from "../../lib/connectionGeneration";
import { watchLiveness } from "../../lib/liveness";
import type { Bot } from "../../proto/Bot";
import { botById, ensureLoaded, historyPaging, isBotDm, isBusy, isRoom, state, type SessionState } from "../../lib/store";
import { prefs, setPrefs } from "../../lib/prefs";
import { onDemand } from "../../lib/onDemand";
import { offlineLate, openBotEditor } from "../../lib/ui";
import { openBotProfile } from "../BotEditor";
import { startingIn } from "../../lib/send";
import { greeting, plural } from "../../lib/util";
import { emptied, focusComposer, openBot, openSession, registerComposer, setDraft, workspace } from "../../lib/workspace";
import { AvatarStack, BotAvatar, botStarters, dmLabel, sessionLabel, botColor } from "../bots";
import { Icon, type IconName } from "../icons";
import { Recent, recentChats } from "../Recent";
import { ChatHeader } from "./ChatHeader";
import { Composer } from "./Composer";
import { MemoryReview, SubagentBarSlot } from "./SubagentGate";
import { Transcript, notesPart, type FollowHandle } from "./Transcript";
import { createVoiceHost, VoiceContext } from "../../lib/voice-host";
import { onPaneAction } from "../../lib/bus";
import { when } from "../../lib/when";
import { terseHead, usePane } from "../PaneContext";

const VoiceChoice = lazy(() => import("./VoiceChoice"));
/** What only a new Tessera needs; App.tsx loads it for one. */
export const beginning = onDemand(() => import("./Beginning"));
const SUGGESTIONS: { icon: IconName; text: string }[] = [
  { icon: "chat", text: "What can you help me with?" },
  { icon: "listChecks", text: "Plan my week" },
  { icon: "globe", text: "Research a topic for me" },
];

export function ChatPane(props: { paneId: string }) {
  const content = () => workspace.panes[props.paneId]?.content;
  const sid = () => {
    const c = content();
    return c?.type === "chat" ? c.sessionId : null;
  };
  const session = (): SessionState | undefined => (sid() ? state.sessions[sid()!] : undefined);
  const info = () => session()?.info;
  /** Its first message is written, and the server has yet to make the chat. */
  const starting = () => startingIn(props.paneId);
  const draftBot = () => {
    const c = content();
    return c?.type === "chat" && !c.sessionId ? botById(c.draft?.botId) : undefined;
  };
  const bot = () => (info()?.kind === "channel" ? undefined : botById(info()?.bot_id)) ?? draftBot();
  const priv = () => {
    const c = content();
    return !!info()?.private || (c?.type === "chat" && !c.sessionId && !!c.draft?.private);
  };
  const pane = usePane();
  const [follow, setFollow] = createSignal<FollowHandle>();
  onCleanup(onPaneAction(props.paneId, (action) => {
    if (action === "voice" && state.ready && !document.hidden) void voiceHost.start(true);
  }));
  const voiceHost = createVoiceHost(props.paneId, session, pane.visible);
  watchLiveness();

  createEffect(
    on(
      () => [sid(), state.ready] as const,
      ([id, ready]) => {
        if (!id || !ready) return;
        const generation = connectionGeneration();
        ensureLoaded(id).catch((e) => {
          if (sid() === id && generation === connectionGeneration() && (e as { code?: string }).code === "not_found" && !state.sessions[id]) emptied(props.paneId);
        });
      },
    ),
  );

  /** What bots or helpers say to each other: without a message box, the keys scroll it. */
  const watched = createMemo(() => isBotDm(info()) ? "bots" : info()?.parent_call && info()?.helper_owner !== "tessera" ? "helper" : "");
  createEffect(() => { if (watched() && follow()) onCleanup(registerComposer(props.paneId, follow()!.focus)); });
  // Its long history goes a while after the last tile that showed it.
  createEffect(() => {
    const id = sid();
    if (id) onCleanup(() => historyPaging.restLater(id));
  });

  const empty = () => {
    const s = session();
    return !!s && s.loaded && !s.hasOlderHistory && !s.entries.length && !s.pending.length && !s.info.task?.goal && !s.info.task?.plan?.length && !isBusy(s.info) && !s.streaming;
  };

  return (
    <VoiceContext.Provider value={voiceHost}>
    <div
      class="chat"
      classList={{ "is-bot": !!bot(), "is-channel": info()?.kind === "channel", "is-private": priv(), terse: terseHead(pane) }}
      style={{ "--bot": bot() ? botColor(bot()!.color) : undefined }}
    >
      <ChatHeader session={session()} />
      <Show when={session()} keyed>
        {(s) => <SubagentBarSlot session={s} />}
      </Show>
      <Show when={voiceHost.choice()}><Suspense><VoiceChoice host={voiceHost} /></Suspense></Show>
      <Show
        when={starting() || (sid() && !empty())}
        fallback={
          <Switch fallback={<Hero paneId={props.paneId} session={session()} />}>
            <Match when={priv()}>
              <PrivateHero paneId={props.paneId} session={session()} />
            </Match>
            <Match when={info()?.kind === "channel"}>
              <ChannelIntro paneId={props.paneId} session={session()!} />
            </Match>
            <Match when={bot()}>
              <BotHero paneId={props.paneId} session={session()} bot={bot()!} />
            </Match>
          </Switch>
        }
      >
        <Show when={starting() || session()?.loaded || (offlineLate() && session()?.pending.length)} fallback={<TranscriptSkeleton missing={state.ready && !session()} />}>
          <Show when={starting() ?? session()} keyed>
            {(s) => <Transcript session={s} paneId={props.paneId} handle={setFollow} />}
          </Show>
        </Show>
        <div class="composer-dock">
          <Show when={session()}>
            <MemoryReview session={session()!} />
          </Show>
          <Show when={notesPart.get() && session()} keyed>{(s) => <Dynamic component={notesPart.get()!.ActivityLine} session={s} paneId={props.paneId} />}</Show>
          <Switch fallback={<Composer paneId={props.paneId} session={session()} />}>
            <Match when={watched() === "bots"}>
              <DmNote session={session()!} />
            </Match>
            <Match when={watched()}>
              <HelperNote session={session()!} />
            </Match>
          </Switch>
        </div>
      </Show>
    </div>
    </VoiceContext.Provider>
  );
}

function PrivateHero(props: { paneId: string; session?: SessionState }) {
  const ended = () => {
    const c = workspace.panes[props.paneId]?.content;
    return c?.type === "chat" && !!c.draft?.ended;
  };
  return (
    <div class="hero private-hero">
      <div class="hero-inner">
        <div class="hero-room" />
        <h1 class="hero-title serif">A private chat</h1>
        <Show when={ended()}><p class="hero-sub">Ended when the server restarted</p></Show>
        <ul class="private-facts">
          <li>
            <Icon name="file" size={14} />
            <span>
              <b>No files, no commands,</b> only the web.
            </span>
          </li>
          <li>
            <Icon name="bookmark" size={14} />
            <span>
              <b>No saved memories or earlier chats</b> are used to start this chat.
            </span>
          </li>
          <li>
            <Icon name="globe" size={14} />
            <span>
              <b>Web search may still send searches out.</b>
            </span>
          </li>
        </ul>
        <Composer paneId={props.paneId} session={props.session} hero />
      </div>
    </div>
  );
}

/** New chat: greeting, composer, and one set of choices. On a phone it is the start page: the last chats come first. */
function Hero(props: { paneId: string; session?: SessionState }) {
  const last = recentChats(5, false, usePane().visible);
  const starts = () => workspace.mode() === "mobile" && !!last().length;
  const recent = recentChats(3);
  return (
    <div class="hero">
      <div class="hero-inner">
        <div class="hero-room" />
        <h1 class="hero-title serif">{greeting()}</h1>
        <p class="hero-sub">What are we working on?</p>
        <Composer paneId={props.paneId} session={props.session} hero />
        <Show when={starts()}><Recent chats={last()} open={(id) => openSession(id)} /></Show>
        {/* Three things to try, one line each; the × hides them (Settings → Help & tour brings them back). */}
        <Show when={prefs.tips && !starts()}>
          <div class="suggestions hero-tips" role="group" aria-label="Suggestions">
            <For each={SUGGESTIONS}>
              {(s) => (
                <button
                  type="button"
                  class="suggestion"
                  onClick={() => {
                    setDraft(props.paneId, s.text);
                    focusComposer(props.paneId);
                  }}
                >
                  <Icon name={s.icon} size={13} />
                  <span>{s.text}</span>
                </button>
              )}
            </For>
            <button type="button" class="icon-btn sm tips-x" aria-label="Hide suggestions" data-tip="Hide suggestions (Settings → Help & tour brings them back)" onClick={() => setPrefs("tips", false)}>
              <Icon name="x" size={12} />
            </button>
          </div>
        </Show>
        {/* One set of choices at a time: tips first, quick picks after they are dismissed. */}
        <Show when={!prefs.tips && !starts() && (state.bots.length || recent().length)}>
          <div class="quick-picks" aria-label="Open in this tile">
            <For each={state.bots.slice(0, 4)}>
              {(b) => (
                <button type="button" class="quick-pick" style={{ "--bot": botColor(b.color) }} onClick={() => openBot(b.id, { pane: props.paneId })} title={`${b.name}, ${b.role}`}>
                  <BotAvatar bot={b} size={18} />
                  <span>{b.name}</span>
                </button>
              )}
            </For>
            <For each={recent()}>
              {(i) => (
                <button type="button" class="quick-pick" onClick={() => openSession(i.id, { pane: props.paneId })} title={`Open “${sessionLabel(i)}” here · ${when(i.updated_at)}`}>
                  <Show when={i.kind === "chat" && botById(i.bot_id)} fallback={<Icon name={i.kind === "channel" ? (i.bot_id ? "lock" : "hash") : "chat"} size={14} />}>
                    <BotAvatar bot={botById(i.bot_id)} size={18} />
                  </Show>
                  <span>{sessionLabel(i)}</span>
                </button>
              )}
            </For>
          </div>
        </Show>
        <Dynamic component={beginning.get()?.FirstLine} />
      </div>
    </div>
  );
}

/** A bot's greeting card: who it is and what to ask it. */
function BotHero(props: { paneId: string; session?: SessionState; bot: Bot }) {
  const b = () => props.bot;
  return (
    <div class="hero bot-hero" style={{ "--bot": botColor(b().color) }}>
      <div class="hero-inner">
        <div class="bot-greet">
          <BotAvatar bot={b()} size={76} class="bot-greet-av" />
          <h1 class="hero-title">
            Hi, I'm <span class="bot-name-big">{b().name}</span>
          </h1>
          <p class="hero-sub">{b().role || "Your bot"}</p>
          <div class="bot-greet-meta">
            <span class="badge">@{b().handle}</span>
            <Show when={b().permission === "auto"}>
              <span class="badge badge-yolo">
                <Icon name="shieldOff" size={11} /> YOLO
              </span>
            </Show>
            <Show when={state.jobs.some((j) => j.bot_id === b().id)}>
              <span class="badge">
                <Icon name="clock" size={11} /> {plural(state.jobs.filter((j) => j.bot_id === b().id).length, "duty", "duties")}
              </span>
            </Show>
            <button type="button" class="link-btn" onClick={() => openBotProfile(b().id)}>
              Profile
            </button>
            <button type="button" class="link-btn" onClick={() => openBotEditor(b().id)}>
              Edit
            </button>
          </div>
        </div>
        <Composer paneId={props.paneId} session={props.session} hero />
        <div class="suggestions" hidden={!prefs.tips || !botStarters(b()).length}>
          <For each={botStarters(b()).slice(0, 4)}>
            {(text) => (
              <button
                type="button"
                class="suggestion"
                onClick={() => {
                  setDraft(props.paneId, text);
                  focusComposer(props.paneId);
                }}
              >
                <span>{text}</span>
              </button>
            )}
          </For>
        </div>
      </div>
    </div>
  );
}

/** Empty channel: who's here and how mentions work. */
function ChannelIntro(props: { paneId: string; session: SessionState }) {
  const info = () => props.session.info;
  const dm = () => isBotDm(info());
  return (
    <div class="hero channel-hero">
      <div class="hero-inner">
        <Show
          when={!dm()}
          fallback={
            <>
              <span class="channel-hero-icon">
                <Icon name="lock" size={26} />
              </span>
              <h1 class="hero-title">{dmLabel(info())}</h1>
              <p class="hero-sub">
                {info().members.length === 1 ? "Where your chats' agents hand work to this bot" : "A private conversation between bots"}. Nothing has been said yet. You can watch it here.
              </p>
            </>
          }
        >
          <AvatarStack ids={info().members} size={44} max={5} />
          <h1 class="hero-title"># {info().title || "Untitled channel"}</h1>
          <p class="hero-sub">
            Everyone replies when you post. <b>@mention</b> a bot to address just them.
          </p>
          <Composer paneId={props.paneId} session={props.session} hero />
          <div class="suggestions">
            <For each={info().members.map((id) => botById(id)).filter((b): b is Bot => !!b)}>
              {(b) => (
                <button
                  type="button"
                  class="suggestion"
                  onClick={() => {
                    setDraft(props.paneId, `@${b.handle} `);
                    focusComposer(props.paneId);
                  }}
                >
                  <BotAvatar bot={b} size={18} />
                  <span>@{b.handle}</span>
                </button>
              )}
            </For>
          </div>
        </Show>
      </div>
    </div>
  );
}

function DmNote(props: { session: SessionState }) {
  const members = () => props.session.info.members.map((id) => botById(id)).filter((b): b is Bot => !!b);
  return (
    <div class="dm-note" role="note">
      <Icon name="lock" size={15} />
      <span>
        {members().length === 1 ? "Your chats' agents hand work to this bot here. You can watch." : "Private conversation between bots. You can watch."}
        <Show when={isRoom(props.session.info) === false && members().length}>
          {" "}
          Message{" "}
          <For each={members()}>
            {(b, i) => (
              <>
                {i() > 0 ? " or " : ""}
                <button type="button" class="link-btn" onClick={() => openBot(b.id, { newPane: true })}>
                  {b.name}
                </button>
              </>
            )}
          </For>{" "}
          directly instead.
        </Show>
      </span>
    </div>
  );
}

/** One of Claude Code's subagents: its steps come from Claude Code; talk to it through the main chat. */
function HelperNote(props: { session: SessionState }) {
  const parent = () => props.session.info.parent_id;
  return (
    <div class="dm-note" role="note">
      <Icon name="eye" size={15} />
      <span>
        A helper of the{" "}
        <Show when={parent()} fallback="main chat">
          <button type="button" class="link-btn" onClick={() => openSession(parent()!, { newPane: true })}>
            main chat
          </button>
        </Show>
        . Write there to steer it.
      </span>
    </div>
  );
}

function TranscriptSkeleton(props: { missing: boolean }) {
  return (
    <div class="transcript-wrap">
      <Show
        when={!props.missing && !offlineLate()}
        fallback={
          <div class="empty-state">
            <Icon name={props.missing ? "alertCircle" : "cloud"} size={22} />
            <p>{props.missing ? "This chat is no longer available." : "Not on this device yet"}</p>
          </div>
        }
      >
        <div class="skeleton" aria-busy="true" aria-label="Loading chat">
          <div class="sk sk-user" />
          <div class="sk sk-line" />
          <div class="sk sk-line w80" />
          <div class="sk sk-line w60" />
          <div class="sk sk-user short" />
          <div class="sk sk-line" />
          <div class="sk sk-line w70" />
        </div>
      </Show>
    </div>
  );
}
