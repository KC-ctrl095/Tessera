// The sidebar's optional views: Bots, Channels, Scheduled and search results.
import { For, Show, createEffect, createMemo, createSignal, onCleanup, type JSX } from "solid-js";
import type { Bot } from "../proto/Bot";
import type { Job } from "../proto/Job";
import type { SearchHit } from "../proto/SearchHit";
import type { SessionInfo } from "../proto/SessionInfo";
import { serverPermission } from "../lib/freedom";
import { YOLO_HELP } from "../lib/actions";
import { deleteBot } from "../lib/botActions";
import { jobLine, jobMenuItems, jobRunStatus, jobScheduleStatus } from "../lib/jobActions";
import "../styles/ux-job.css";
import { dragItem } from "../lib/dragState";
import { chatState, stateWords, type StateSaid } from "../lib/chatState";
import { focusTile } from "../lib/needs";
import { spawnTile } from "../lib/spawn";
import { botById, needsYou, state } from "../lib/store";
import { openBotEditor, openChannelEditor, openJobEditor, setJumpTarget } from "../lib/ui";
import { plural } from "../lib/util";
import { ahead, when } from "../lib/when";
import { openBot, openSession, type OpenOpts } from "../lib/workspace";
import { BotAvatar, botColor, botState } from "./bots";
import { openBotProfile } from "./BotEditor";
import { FoundText, SOME, Still, around, createFinder, fileLines, hitTitle, hitWhen } from "./Found";
import { Icon } from "./icons";
import { longPress, openMenu, type MenuItem } from "./primitives";
import type { FoundCounts, SidebarTab } from "./Sidebar";
import { Snippet } from "./Snippet";
import { StateLine } from "./StateLine";
import { NoteRow } from "./notes/NotesList";

export { NotesList } from "./notes/NotesList";

type Shared = {
  closeDrawer: () => void;
  placement: () => OpenOpts;
  /** The whole section, under a line that says how many there are: not among search results. */
  head?: boolean;
};

/** The line above a section: what is in it, and the way to one more. */
const PanelHead = (props: { text: JSX.Element; action?: JSX.Element }) => (
  <div class="sb-panel-head" classList={{ "with-action": !!props.action }}>
    <span class="sb-panel-count">{props.text}</span>
    {props.action}
  </div>
);

const AddTo = (props: { add: string; onAdd: () => void }) => (
  <button type="button" class="btn btn-sm sb-panel-add" aria-label={props.add} onClick={props.onAdd}>
    <Icon name="plus" size={14} /> {props.add}
  </button>
);

/** A section with nothing in it yet: what it is for, with an example, and the way to the first one. */
const First = (props: { is: string; add: string; onAdd: () => void }) => (
  <div class="sb-none">
    <p>{props.is}</p>
    <AddTo add={props.add} onAdd={props.onAdd} />
  </div>
);

export const NoNotes = (props: Shared) => (
  <First is="Notes keep what you want to find again, like a packing list." add="New note" onAdd={() => { props.closeDrawer(); spawnTile("note"); }} />
);

export function BotsView(props: Shared & {
  /** Those a search found, else all by name. */
  bots?: Bot[];
  variant: "full" | "drawer";
  focusedSession: () => string | null | undefined;
  otherPlace: (go: (opts: OpenOpts) => unknown) => MenuItem;
}) {
  const botMenu = (b: Bot): MenuItem[] => [
    { label: `Chat with ${b.name}`, icon: "chat", onSelect: () => (openBot(b.id, props.placement()), props.closeDrawer()) },
    { label: "Profile", icon: "user", onSelect: () => openBotProfile(b.id) },
    props.otherPlace((o) => openBot(b.id, o)),
    { label: "Start a fresh chat", icon: "compose", onSelect: () => (openBot(b.id, { newPane: true, fresh: true }), props.closeDrawer()) },
    { label: `New channel with ${b.name}`, icon: "hash", onSelect: () => openChannelEditor([b.id]) },
    { separator: true },
    { label: "Edit bot…", icon: "pencil", onSelect: () => openBotEditor(b.id) },
    { label: "Delete bot…", icon: "trash", danger: true, onSelect: () => void deleteBot(b) },
  ];

  const all = createMemo(() => [...state.bots].sort((a, b) => a.name.localeCompare(b.name)));
  const BotRow = (p: { b: Bot }) => {
    const lp = longPress((x, y) => openMenu({ x, y }, botMenu(p.b)));
    /** What it waits for or does, as the row of that chat says it. Pressed, it leads there. */
    const now = createMemo(() => botState(p.b.id));
    const showing = () => {
      const f = props.focusedSession();
      const info = f ? state.sessions[f]?.info : undefined;
      return info?.kind === "chat" && info.bot_id === p.b.id;
    };
    return (
      <li
        class="srow srow-chat brow"
        classList={{ active: showing(), says: !!now() }}
        style={{ "--bot": botColor(p.b.color) }}
        onContextMenu={(e) => {
          e.preventDefault();
          openMenu({ x: e.clientX, y: e.clientY }, botMenu(p.b));
        }}
        {...lp}
        onPointerDown={(e) => {
          lp.onPointerDown(e);
          dragItem(e, { kind: "bot", id: p.b.id }, p.b.name);
        }}
      >
        <button
          type="button"
          class="srow-main"
          onClick={() => {
            openBot(p.b.id, props.placement());
            props.closeDrawer();
          }}
          onAuxClick={(e) => {
            if (e.button !== 1) return;
            openBot(p.b.id, props.placement());
            props.closeDrawer();
          }}
          title={stateWords(now()) || `${p.b.name}, ${p.b.role}`}
        >
          <span class="brow-av">
            <BotAvatar bot={p.b} size={20} />
          </span>
          <span class="srow-text">
            <span class="srow-name">
              <span class="srow-title">{p.b.name}</span>
              <Show when={serverPermission(p.b.permission) === "auto"}>
                <Icon name="shieldOff" size={12} class="brow-yolo" aria-label={`YOLO. ${YOLO_HELP}.`} />
              </Show>
            </span>
            <Show when={now()}>{(s) => <StateLine of={s()} />}</Show>
          </span>
        </button>
        <button type="button" class="icon-btn sm srow-more" aria-label={`Options for ${p.b.name}`} aria-haspopup="menu" onClick={(e) => openMenu(e.currentTarget, botMenu(p.b), "bottom-end")}>
          <Icon name="more" size={15} />
        </button>
      </li>
    );
  };

  return (
    <Show when={state.bots.length || !props.head} fallback={<First is="A bot is a helper with one job, like a cook who remembers what you don't eat." add="New bot" onAdd={() => openBotEditor()} />}>
      {props.head && <PanelHead
        text={plural(state.bots.length, "bot", "bots")}
        action={<AddTo add="New bot" onAdd={() => openBotEditor()} />}
      />}
      <ul class="srows">
        <For each={props.bots ?? all()}>{(b) => <BotRow b={b} />}</For>
      </ul>
    </Show>
  );
}

export function ChannelsView(props: Shared & { channels: SessionInfo[]; SessionRow: (p: { s: SessionInfo }) => JSX.Element }) {
  const { SessionRow } = props;
  // What waits for the person first, then rooms, then private bot DMs; newest first within each.
  const shown = createMemo(() => [...props.channels].sort((a, b) => Number(needsYou(b.id)) - Number(needsYou(a.id)) || Number(!!a.bot_id) - Number(!!b.bot_id) || b.updated_at - a.updated_at));
  return (
    <Show when={props.channels.length} fallback={<First is="In a channel several bots work on one thing with you, like planning a trip." add="New channel" onAdd={() => openChannelEditor()} />}>
      <PanelHead text={plural(props.channels.length, "channel", "channels")} />
      <ul class="srows">
        <For each={shown()}>{(s) => <SessionRow s={s} />}</For>
      </ul>
    </Show>
  );
}

export function JobsView(props: Shared & {
  /** Those a search found, else all: what waits for the person, then the next to run, paused ones last. */
  jobs?: Job[];
  jobFailed: (j: Job) => boolean;
}) {
  /** To the chat of a run, and there to what waits for the person. */
  const openRun = (id: string) => {
    const pane = openSession(id, props.placement());
    if (chatState(id)?.kind === "needs") focusTile(pane);
    props.closeDrawer();
  };
  const jobMenu = (j: Job) => jobMenuItems(j, { edit: () => openJobEditor(j), open: openRun });

  const all = createMemo(() => [...state.jobs].sort((a, b) => Number(needsYou(b.last_session)) - Number(needsYou(a.last_session)) || Number(!a.enabled) - Number(!b.enabled) || (a.next_run ?? Infinity) - (b.next_run ?? Infinity)));
  const JobRow = (p: { j: Job }) => {
    /** What its run does now, as the row of that chat says it, else how often it comes and how the last one went, with
     *  the sign of an answer nobody opened yet. When it waits for the person the row leads there, not to its settings. */
    const now = createMemo((): StateSaid => {
      const chat = chatState(p.j.last_session), run = jobRunStatus(p.j);
      if (chat?.kind === "needs" || (run && /working|waiting/.test(chat?.kind ?? ""))) return chat!;
      if (run) return { kind: run === "Needs approval" ? "needs" : "working", words: run };
      return { kind: props.jobFailed(p.j) ? "stopped" : chat?.kind === "done" ? "done" : undefined, words: jobLine(p.j) };
    });
    const lp = longPress((x, y) => openMenu({ x, y }, jobMenu(p.j)));
    return (
      <li
        class="srow ux-job-row"
        classList={{ paused: !p.j.enabled, says: true, news: now().kind === "done" }}
        onContextMenu={(e) => {
          e.preventDefault();
          openMenu({ x: e.clientX, y: e.clientY }, jobMenu(p.j));
        }}
        {...lp}
      >
        <button
          type="button"
          class="srow-main"
          onClick={() => {
            if (now().kind === "needs" || now().kind === "done") return openRun(p.j.last_session!);
            openJobEditor(p.j);
          }}
        >
          <span class="srow-lead">
            <Show when={botById(p.j.bot_id)} fallback={<Icon name="clock" size={14} />}>
              <BotAvatar bot={botById(p.j.bot_id)} size={18} />
            </Show>
          </span>
          <span class="srow-text">
            <span class="srow-name">
              <span class="srow-title">{p.j.name}</span>
              <span class="srow-meta">
                <Show when={p.j.enabled && p.j.next_run} fallback={p.j.bot_id && !botById(p.j.bot_id) ? "Its bot is gone" : jobScheduleStatus(p.j)}><span class="sr-only">Next run </span>{ahead(p.j.next_run!)}</Show>
              </span>
            </span>
            <StateLine of={now()} />
          </span>
        </button>
        <button type="button" class="icon-btn sm srow-more" aria-label={`Options for ${p.j.name}`} aria-haspopup="menu" onClick={(e) => openMenu(e.currentTarget, jobMenu(p.j), "bottom-end")}>
          <Icon name="more" size={15} />
        </button>
      </li>
    );
  };

  return (
    <Show when={state.jobs.length || !props.head} fallback={<First is="A scheduled task does something by itself, like a reminder every morning." add="New task" onAdd={() => openJobEditor()} />}>
      {props.head && <PanelHead
        text={plural(state.jobs.length, "scheduled task", "scheduled tasks")}
        action={<AddTo add="New task" onAdd={() => openJobEditor()} />}
      />}
      <ul class="srows">
        <For each={props.jobs ?? all()}>{(j) => <JobRow j={j} />}</For>
      </ul>
    </Show>
  );
}

/** A few of each kind come first; the rest is one press away. */
const FEW = 5;

/** A group of search results. */
function Group<T>(props: { id: SidebarTab | "remembered" | "settings" | "files" | "messages"; label: string; items: T[]; children: (items: () => T[]) => JSX.Element }) {
  const [all, setAll] = createSignal(false);
  // Never a line that says "1 more": that one has room here.
  const shown = createMemo(() => (all() || props.items.length <= FEW + 1 ? props.items : props.items.slice(0, FEW)));
  return (
    <Show when={props.items.length}>
      <section class="sb-group" data-group={props.id} aria-label={props.label}>
        <div class="sb-sub vsub">{props.label}</div>
        {props.children(shown)}
        <Show when={shown().length < props.items.length}>
          <button type="button" class="sb-rest" onClick={() => setAll(true)}>{props.items.length - FEW} more</button>
        </Show>
      </section>
    </Show>
  );
}

const GROUPS = ["chats", "bots", "channels", "jobs", "notes", "remembered", "settings", "files", "messages"] as const;

/** Searching: what is named like the words in every section, what the open one lists first, then what was sent and said. */
export function SearchView(props: Omit<Parameters<typeof BotsView>[0], "head" | "bots"> & Omit<Parameters<typeof JobsView>[0], "head" | "jobs"> & {
  query: string;
  open: SidebarTab;
  focusedNote: string | null;
  SessionRow: (p: { s: SessionInfo; title?: (name: string) => JSX.Element }) => JSX.Element;
  onFound: (found: FoundCounts | null) => void;
}) {
  const { SessionRow } = props;
  const found = createFinder(() => props.query);
  createEffect(() => props.onFound({
    searching: found.searching(),
    chats: found.chats().length + found.messages().length,
    bots: found.bots().length,
    channels: found.channels().length,
    jobs: found.jobs().length,
    notes: found.notes().length,
  }));
  onCleanup(() => props.onFound(null));
  const nothing = () => !found.searching() && ![found.chats, found.bots, found.channels, found.jobs, found.notes, found.remembered, found.settings, found.files, found.messages, found.some].some((list) => list().length);
  const sessions = (list: () => SessionInfo[]) => (
    <ul class="srows">
      <For each={list()}>{(s) => <SessionRow s={s} title={(name) => <Snippet text={name} query={props.query} raw />} />}</For>
    </ul>
  );
  const Hit = (p: { title: string; when?: string; text?: string; said?: boolean; still?: JSX.Element; open: () => void }) => (
    <li>
      <button type="button" class="hit" onClick={() => p.open()}>
        {p.still}
        <FoundText title={p.title} when={p.when} text={p.text} query={props.query} said={p.said} />
      </button>
    </li>
  );
  const go = (open: () => void) => () => {
    open();
    props.closeDrawer();
  };
  const openHit = (sessionId: string, seq?: number, find?: string) => {
    const pane = openSession(sessionId, props.placement());
    if (pane && seq) setJumpTarget({ paneId: pane, sessionId, seq, find });
  };
  const Messages = (p: { label: string; items: SearchHit[] }) => (
    <Group id="messages" label={p.label} items={p.items}>
      {(list) => (
        <ul class="hits">
          <For each={list()}>{(h) => <Hit title={hitTitle(h)} when={hitWhen(h)} text={h.snippet} said open={go(() => openHit(h.session_id, h.seq, h.output ? props.query : undefined))} />}</For>
        </ul>
      )}
    </Group>
  );
  const order = createMemo((): (typeof GROUPS)[number][] => {
    const first = found.filesFirst() ? "files" : props.open;
    return [first, ...GROUPS.filter((id) => id !== first)];
  });
  const groups: Record<(typeof GROUPS)[number], () => JSX.Element> = {
    chats: () => <Group id="chats" label="Chats" items={found.chats()}>{sessions}</Group>,
    bots: () => (
      <Group id="bots" label="Bots" items={found.bots()}>
        {(list) => <BotsView bots={list()} variant={props.variant} focusedSession={props.focusedSession} otherPlace={props.otherPlace} closeDrawer={props.closeDrawer} placement={props.placement} />}
      </Group>
    ),
    channels: () => <Group id="channels" label="Channels" items={found.channels()}>{sessions}</Group>,
    jobs: () => (
      <Group id="jobs" label="Scheduled" items={found.jobs()}>
        {(list) => <JobsView jobs={list()} jobFailed={props.jobFailed} closeDrawer={props.closeDrawer} placement={props.placement} />}
      </Group>
    ),
    notes: () => (
      <Group id="notes" label="Notes" items={found.notes()}>
        {(list) => (
          <ul class="srows">
            <For each={list()}>{(n) => <NoteRow note={n} by text={found.noteText(n.id)} onPick={props.closeDrawer} active={props.focusedNote === n.id} query={props.query} />}</For>
          </ul>
        )}
      </Group>
    ),
    remembered: () => (
      <Group id="remembered" label="Remembered" items={found.remembered()}>
        {(list) => (
          <ul class="hits">
            <For each={list()}>{(p) => <Hit title={around(p.text, props.query)} text={p.home} open={p.open} />}</For>
          </ul>
        )}
      </Group>
    ),
    settings: () => (
      <Group id="settings" label="Settings" items={found.settings()}>
        {(list) => (
          <ul class="hits">
            <For each={list()}>{(p) => <Hit title={p.text} text={p.home} open={p.open} />}</For>
          </ul>
        )}
      </Group>
    ),
    files: () => (
      <Group id="files" label="Pictures and files" items={found.files()}>
        {(list) => (
          <ul class="hits">
            <For each={list()}>{(h) => <Hit {...fileLines(h, props.query)} when={when(h.file.created_at)} still={<Still file={h.file} />} open={go(() => openHit(h.file.session_id!, h.seq))} />}</For>
          </ul>
        )}
      </Group>
    ),
    messages: () => <Messages label="Messages" items={found.messages()} />,
  };
  return (
    <>
      <For each={order()}>{(id) => groups[id]()}</For>
      <Messages label={SOME} items={found.some()} />
      <Show when={nothing()}>
        <p class="sb-empty">Nothing matches “{props.query}”.</p>
      </Show>
    </>
  );
}
