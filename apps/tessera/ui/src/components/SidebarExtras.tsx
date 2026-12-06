// The sidebar's optional views: Bots, Scheduled and search results.
import { For, Show, createMemo, type JSX } from "solid-js";
import type { Bot } from "../proto/Bot";
import type { Job } from "../proto/Job";
import type { NoteInfo } from "../proto/NoteInfo";
import type { SearchHit } from "../proto/SearchHit";
import type { SessionInfo } from "../proto/SessionInfo";
import { deleteBot, deleteJob, runJobNow } from "../lib/actions";
import { dragItem } from "../lib/drag";
import { api, botById, state } from "../lib/store";
import { openBotEditor, openChannelEditor, openJobEditor, toastError } from "../lib/ui";
import { plural, relTime } from "../lib/util";
import { openBot, openSession, type OpenOpts } from "../lib/workspace";
import { BotAvatar, botBusy, botColor } from "./bots";
import { openBotProfile } from "./BotEditor";
import { Icon, Tessellate } from "./icons";
import { longPress, openMenu, type MenuItem } from "./primitives";
import type { SidebarTab } from "./Sidebar";
import { Snippet } from "./Snippet";
import { NoteRow } from "./notes/NotesList";

type Shared = {
  closeDrawer: () => void;
  placement: () => OpenOpts;
  panelHead?: (p: { text: JSX.Element; action?: JSX.Element }) => JSX.Element;
};

export function BotsView(props: Shared & {
  bots: Bot[];
  variant: "full" | "drawer";
  focusedSession: () => string | null | undefined;
  otherPlace: (go: (opts: OpenOpts) => unknown) => MenuItem;
}) {
  const botMenu = (b: Bot): MenuItem[] => [
    { label: `Chat with ${b.name}`, icon: "chat", onSelect: () => (openBot(b.id, props.placement()), props.closeDrawer()) },
    { label: "Profile", icon: "user", onSelect: () => (openBotProfile(b.id), props.closeDrawer()) },
    props.otherPlace((o) => openBot(b.id, o)),
    { label: "Start a fresh chat", icon: "compose", onSelect: () => (openBot(b.id, { newPane: true, fresh: true }), props.closeDrawer()) },
    { label: `New channel with ${b.name}`, icon: "hash", onSelect: () => openChannelEditor([b.id]) },
    { separator: true },
    { label: "Edit bot…", icon: "pencil", onSelect: () => openBotEditor(b.id) },
    { label: "Delete bot…", icon: "trash", danger: true, onSelect: () => void deleteBot(b) },
  ];

  const BotRow = (p: { b: Bot }) => {
    const lp = longPress((x, y) => openMenu({ x, y }, botMenu(p.b)));
    const busy = () => botBusy(p.b.id);
    const showing = () => {
      const f = props.focusedSession();
      const info = f ? state.sessions[f]?.info : undefined;
      return info?.kind === "chat" && info.bot_id === p.b.id;
    };
    return (
      <li
        class="srow brow"
        classList={{ active: showing() }}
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
          title={`${p.b.name} — ${p.b.role}`}
        >
          <span class="brow-av">
            <BotAvatar bot={p.b} size={20} />
          </span>
          <span class="srow-title">{p.b.name}</span>
          <Show when={p.b.permission === "auto"}>
            <Icon name="shieldOff" size={12} class="brow-yolo" aria-label="YOLO: never asks" />
          </Show>
          <Show when={busy()} fallback={<span class="brow-role">{p.b.role}</span>}>
            <Tessellate size={8} label="Working" />
          </Show>
        </button>
        <button type="button" class="icon-btn sm srow-more" aria-label={`Options for ${p.b.name}`} aria-haspopup="menu" onClick={(e) => openMenu(e.currentTarget, botMenu(p.b), "bottom-end")}>
          <Icon name="more" size={15} />
        </button>
      </li>
    );
  };

  const Header = props.panelHead;
  return (
    <>
      {Header && <Header
        text={plural(state.bots.length, "bot", "bots")}
        action={props.variant === "drawer" ? (
          <button
            type="button"
            class="btn btn-sm sb-panel-add"
            aria-label="Add new bot"
            onClick={() => {
              props.closeDrawer();
              openBotEditor();
            }}
          >
            <Icon name="plus" size={14} /> Add new bot
          </button>
        ) : undefined}
      />}
      <ul class="srows">
        <For each={props.bots}>{(b) => <BotRow b={b} />}</For>
      </ul>
    </>
  );
}

export function JobsView(props: Shared & { jobs: Job[]; jobRunning: (j: Job) => boolean; jobFailed: (j: Job) => boolean }) {
  /** A scheduled task's other actions: its last run, run it now, pause it, delete it. */
  const jobMenu = (j: Job): MenuItem[] => [
    { label: "Edit…", icon: "pencil", onSelect: () => (openJobEditor(j), props.closeDrawer()) },
    ...(j.last_session ? [{ label: "Open the last run", icon: "chat" as const, onSelect: () => (openSession(j.last_session!, props.placement()), props.closeDrawer()) }] : []),
    { label: "Run now", icon: "play", onSelect: () => void runJobNow(j) },
    { label: j.enabled ? "Pause" : "Resume", icon: j.enabled ? "pause" : "play", onSelect: () => void api.saveJob({ ...j, enabled: !j.enabled }).catch((e) => toastError(e)) },
    { separator: true },
    { label: "Delete…", icon: "trash", danger: true, onSelect: () => void deleteJob(j) },
  ];

  const JobRow = (p: { j: Job }) => {
    const lp = longPress((x, y) => openMenu({ x, y }, jobMenu(p.j)));
    return (
      <li
        class="srow"
        classList={{ paused: !p.j.enabled }}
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
            openJobEditor(p.j);
            props.closeDrawer();
          }}
          title="Edit this scheduled task"
        >
          <span class="srow-lead">
            <Show when={botById(p.j.bot_id)} fallback={<Icon name="clock" size={14} />}>
              <BotAvatar bot={botById(p.j.bot_id)} size={18} />
            </Show>
          </span>
          <span class="srow-title">{p.j.name}</span>
          <Show when={props.jobFailed(p.j)}>
            <span class="srow-err" role="img" aria-label={`Last run ${p.j.last_status === "error" ? "failed" : p.j.last_status}`} title={`Last run ${p.j.last_status === "error" ? "failed" : p.j.last_status}`} />
          </Show>
          <Show when={props.jobRunning(p.j)} fallback={<span class="srow-meta">{!p.j.enabled ? (p.j.ended ? "ended" : "paused") : p.j.next_run ? relTime(p.j.next_run) : ""}</span>}>
            <Tessellate size={8} label="Running" />
          </Show>
        </button>
        <button type="button" class="icon-btn sm srow-more" aria-label={`Options for ${p.j.name}`} aria-haspopup="menu" onClick={(e) => openMenu(e.currentTarget, jobMenu(p.j), "bottom-end")}>
          <Icon name="more" size={15} />
        </button>
      </li>
    );
  };

  const nextJob = createMemo(() => state.jobs.filter((j) => j.enabled && j.next_run).sort((a, b) => a.next_run! - b.next_run!)[0]);

  const Header = props.panelHead;
  return (
    <>
      {Header && <Header
        text={
          <>
            {plural(state.jobs.length, "scheduled task", "scheduled tasks")}
            <Show when={nextJob()}>{(j) => <span class="sb-panel-sub"> · next {relTime(j().next_run!)}</span>}</Show>
          </>
        }
      />}
      <ul class="srows">
        <For each={props.jobs}>{(j) => <JobRow j={j} />}</For>
      </ul>
    </>
  );
}

/** A group of search results. */
const Group = (p: { id: SidebarTab | "messages"; label: string; count?: number; children: JSX.Element }) => (
  <section class="sb-sec sb-group" data-group={p.id}>
    <div class="sb-sec-head">
      <span class="sb-sec-toggle static">
        <span>{p.label}</span>
        <Show when={p.count}>
          <span class="count">{p.count}</span>
        </Show>
      </span>
    </div>
    <div class="sb-sec-body">{p.children}</div>
  </section>
);

/** Searching: every section's matches, then messages. */
export function SearchView(props: Omit<Parameters<typeof BotsView>[0], 'panelHead'> & Omit<Parameters<typeof JobsView>[0], 'panelHead'> & {
  chats: SessionInfo[];
  channels: SessionInfo[];
  notes: NoteInfo[];
  focusedNote: string | null;
  hits: SearchHit[] | null;
  searching: boolean;
  query: string;
  needle: string;
  hasMatches: boolean;
  SessionRow: (p: { s: SessionInfo }) => JSX.Element;
  openHit: (hit: SearchHit) => void;
}) {
  const { SessionRow } = props;
  return (
    <>
      <Show when={props.chats.length}>
        <Group id="chats" label="Chats" count={props.chats.length}>
          <ul class="srows">
            <For each={props.chats}>{(s) => <SessionRow s={s} />}</For>
          </ul>
        </Group>
      </Show>
      <Show when={props.bots.length}>
        <Group id="bots" label="Bots" count={props.bots.length}>
          <BotsView bots={props.bots} variant={props.variant} focusedSession={props.focusedSession} otherPlace={props.otherPlace} closeDrawer={props.closeDrawer} placement={props.placement} />
        </Group>
      </Show>
      <Show when={props.channels.length}>
        <Group id="channels" label="Channels" count={props.channels.length}>
          <ul class="srows">
            <For each={props.channels}>{(s) => <SessionRow s={s} />}</For>
          </ul>
        </Group>
      </Show>
      <Show when={props.jobs.length}>
        <Group id="jobs" label="Scheduled" count={props.jobs.length}>
          <JobsView jobs={props.jobs} jobRunning={props.jobRunning} jobFailed={props.jobFailed} closeDrawer={props.closeDrawer} placement={props.placement} />
        </Group>
      </Show>
      <Show when={props.notes.length}>
        <Group id="notes" label="Notes" count={props.notes.length}>
          <ul class="srows">
            <For each={props.notes}>{(n) => <NoteRow note={n} onPick={props.closeDrawer} active={props.focusedNote === n.id} query={props.needle} />}</For>
          </ul>
        </Group>
      </Show>
      <Show when={props.hits}>
        <Group id="messages" label="Messages">
          <Show when={!props.hits!.length && !props.searching}>
            <p class="sb-empty">No messages match “{props.query}”.</p>
          </Show>
          <ul class="hits">
            <For each={props.hits!}>
              {(h) => (
                <li>
                  <button type="button" class="hit" onClick={() => props.openHit(h)}>
                    <span class="hit-title">{h.session_title || "Untitled chat"}</span>
                    <span class="hit-snippet">
                      <Snippet text={h.snippet} query={props.needle} />
                    </span>
                  </button>
                </li>
              )}
            </For>
          </ul>
        </Group>
      </Show>
      <Show when={!props.hits && !props.searching && !props.hasMatches}>
        <p class="sb-empty">Nothing matches “{props.query}”.</p>
      </Show>
    </>
  );
}
