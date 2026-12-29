import { For, Show, createEffect, createMemo, createSignal, on } from "solid-js";
import "../styles/palette.css";
import type { SearchHit } from "../proto/SearchHit";
import type { Bot } from "../proto/Bot";
import type { SessionInfo } from "../proto/SessionInfo";
import type { FileHit } from "../proto/FileHit";
import type { SharedFile } from "../proto/SharedFile";
import { abortSession, compactSession, fastAvailable, goesOnIn, forkAndOpen, newPrivateChat, paneSessionId, paneSettings, patchPane, requestClosePane, setPaneFast, toggleYolo } from "../lib/actions";
import { confirmDeleteMosaic, toggleMosaicLocal } from "../lib/mosaicActions";
import { paneAction } from "../lib/bus";
import { openNote } from "../lib/notes";
import { isReadOnly } from "../lib/noteView";
import { prefs, resolvedTheme, setPrefs } from "../lib/prefs";
import { canRewind } from "../lib/rewind";
import { lastUserSeq, rewindLast } from "../lib/rewindLast";
import { goToMosaic } from "../lib/needs";
import { nameRank } from "../lib/search";
import { findModel, isBusy, state } from "../lib/store";
import { shortLabel } from "../lib/thinking";
import { confirmDialog, openBotEditor, openChannelEditor, openJobEditor, openSettings, setArchivedOpen, setCheatsheetOpen, setJumpTarget, setPaletteOpen } from "../lib/ui";
import { spawnTile } from "../lib/spawn";
import { SPAWN } from "../lib/spawnFill";
import { ownRow, plural, touchUi } from "../lib/util";
import { openMosaics } from "../lib/mosaicsPage";
import { REOPEN_KEYS, canReopen, reopenTile } from "../lib/reopen";
import {
  LAYOUTS,
  cycleLayout,
  firstFreeWorkspace,
  moveToWorkspace,
  newChat,
  newWorkspace,
  openBot,
  openSession,
  setLayoutKind,
  splitPane,
  toggleMaximize,
  usedWorkspaces,
  workspace,
  type OpenOpts,
} from "../lib/workspace";
import { when } from "../lib/when";
import { BotAvatar, sessionLabel } from "./bots";
import { FoundText, SOME, Still, UNREAD, around, best, createFinder, fileLines, hitTitle, hitWhen, type Place } from "./Found";
import { Icon, Spinner, type IconName } from "./icons";
import { Modal } from "./primitives";
import { Snippet } from "./Snippet";
import { ALT, LAYOUT_ICON, MOD, SHIFT } from "./TopBar";
import { revealSidebarTab } from "./Sidebar";

interface Cmd {
  id: string;
  label: string;
  icon: IconName;
  bot?: Bot;
  file?: SharedFile;
  hint?: string;
  sub?: string;
  /** The line that has the words: then two lines, the name above it. */
  text?: string;
  run: () => void;
  /** Ctrl/Cmd+Enter: open in the selected tile. */
  runAlt?: () => void;
}

/** The letters in this order, scattered through the name: worth showing only when nothing better is found. */
function scattered(q: string, name: string): boolean {
  let j = 0;
  for (const c of name.toLowerCase()) if (c === q[j]) j++;
  return j === q.length;
}

/** Every chat something goes on in (what helpers do ends with their chat). */
const atWork = () => Object.values(state.sessions).map((s) => s.info).filter((i) => i.kind !== "subagent" && goesOnIn(i));

async function stopAll() {
  const n = atWork().length;
  if (await confirmDialog({ title: "Stop all agents?", body: `${plural(n, "chat stops", "chats stop")}. What they did so far stays.`, confirmLabel: "Stop all", danger: true }))
    await Promise.all(atWork().map((i) => abortSession(i.id)));
}

/** The most of one kind; the sidebar's search shows them all. */
const MOST = 8;

export function CommandPalette() {
  const [q, setQ] = createSignal("");
  const [sel, setSel] = createSignal(0);
  /** `>`: only commands, `@`: only bots. */
  const only = () => /^[>@]/.exec(q().trim())?.[0];
  const needle = () => (only() ? q().trim().slice(1) : q()).trim().toLowerCase();
  const found = createFinder(() => (only() ? "" : needle()));
  let list!: HTMLDivElement;
  const close = () => setPaletteOpen(false);
  const touch = touchUi();
  const focusedSid = () => {
    const f = workspace.focused();
    return f ? paneSessionId(f) : null;
  };

  const actions = (): Cmd[] => {
    const sid = focusedSid();
    const f = workspace.focused();
    const a: Cmd[] = [
      { id: "new", label: "New chat", icon: "compose", hint: `${MOD} N`, run: () => newChat({ newPane: true }) },
      { id: "private", label: "New private chat", icon: "veil", sub: "Not saved, gone when closed", run: () => newPrivateChat() },
      { id: "split-r", label: "Split right", icon: "splitRight", run: () => splitPane("right") },
      { id: "split-d", label: "Split down", icon: "splitDown", run: () => splitPane("bottom") },
      { id: "close", label: "Close tile", icon: "x", hint: `${ALT} W`, run: () => void requestClosePane() },
      ...(canReopen() ? [{ id: "reopen", label: "Reopen closed tile", icon: "rewind" as const, hint: REOPEN_KEYS, run: reopenTile }] : []),
      ...(workspace.mode() === "mobile" || workspace.order().length < 2 ? [] : [{ id: "max", label: workspace.maximized() ? "Restore layout" : "Full screen", icon: "maximize" as const, hint: `${ALT} F`, run: () => toggleMaximize() }]),
      { id: "layout-next", label: "Next layout", icon: "layoutDwindle", hint: `${ALT} Space`, run: () => cycleLayout() },
      ...(touchUi() ? [] : [{ id: "keys", label: "Keyboard shortcuts", icon: "keyboard" as const, hint: `${ALT} /`, run: () => setCheatsheetOpen(true) }]),
      { id: "bot-new", label: "New bot…", icon: "bot", run: () => openBotEditor() },
      { id: "channel-new", label: "New channel…", icon: "hash", run: () => openChannelEditor() },
      { id: "job-new", label: "New scheduled task…", icon: "clock", run: () => openJobEditor() },
      { id: "switcher", label: "All mosaics", icon: "workspaces", hint: touchUi() ? undefined : `${MOD} Tab`, run: () => openMosaics() },
      ...(ownRow() ? [] : [{
        id: "ws-local",
        label: workspace.localOf(workspace.active()) ? "Share this mosaic with my other devices" : "Keep this mosaic only on this device",
        icon: "lock" as const,
        sub: workspace.localOf(workspace.active()) ? "Your other devices show it again" : "Your other devices stop showing it",
        run: () => toggleMosaicLocal(workspace.active()),
      }]),
      ...LAYOUTS.map((l): Cmd => ({ id: `layout-${l.id}`, label: `Layout: ${l.label}`, icon: LAYOUT_ICON[l.id], sub: l.desc, run: () => setLayoutKind(l.id) })),
      ...usedWorkspaces()
        .filter((i) => i !== workspace.active())
        .map(
          (i): Cmd => ({
            id: `ws-${i}`,
            label: `Go to ${workspace.titleOf(i)}`,
            icon: "mosaic",
            hint: `${ALT} ${i + 1}`,
            sub: plural(workspace.orderOf(i).length, "tile", "tiles"),
            run: () => goToMosaic(i),
          }),
        ),
      ...(usedWorkspaces().length > 1
        ? [
            {
              id: "ws-del",
              label: `Delete this mosaic (${workspace.titleOf(workspace.active())})`,
              icon: "trash" as const,
              sub: "Its tiles close; the chats stay",
              run: () => void confirmDeleteMosaic(workspace.active()),
            },
          ]
        : []),
      ...(firstFreeWorkspace() >= 0
        ? [
            { id: "ws-new", label: "New mosaic", icon: "mosaic" as const, hint: `${ALT} ${firstFreeWorkspace() + 1}`, run: () => void newWorkspace() },
            {
              id: "mv-new",
              label: "Move tile to a new mosaic",
              icon: "swap" as const,
              hint: `${ALT} ${SHIFT} ${firstFreeWorkspace() + 1}`,
              run: () => moveToWorkspace(workspace.focused(), firstFreeWorkspace()),
            },
          ]
        : []),
      ...usedWorkspaces()
        .filter((i) => i !== workspace.active())
        .map(
          (i): Cmd => ({
            id: `mv-${i}`,
            label: `Move tile to ${workspace.titleOf(i)}`,
            icon: "swap",
            hint: `${ALT} ${SHIFT} ${i + 1}`,
            run: () => moveToWorkspace(workspace.focused(), i),
          }),
        ),
      ...(sid && isBusy(state.sessions[sid]?.info) ? [{ id: "stop", label: "Stop this chat", icon: "stop" as const, hint: touchUi() ? undefined : "Esc Esc", run: () => paneAction(f!, "stop") }] : []),
      ...(atWork().length ? [{ id: "stop-all", label: "Stop all agents", icon: "stop" as const, sub: plural(atWork().length, "chat", "chats"), run: () => void stopAll() }] : []),
      { id: "model", label: "Change model…", icon: "cube", run: () => f && paneAction(f, "model") },
      { id: "perm", label: "Change permissions…", icon: "shield", run: () => f && paneAction(f, "permission") },
      {
        id: "yolo",
        label: f && paneSettings(f).permission === "auto" ? "Turn YOLO off for this chat" : "Turn YOLO on for this chat",
        icon: "shieldOff",
        run: () => f && void toggleYolo(f),
      },
      { id: "think", label: "Change thinking…", icon: "brain", run: () => f && paneAction(f, "thinking") },
      ...(f
        ? (findModel(paneSettings(f).model)?.thinking ?? []).map(
            (o): Cmd => ({
              id: `think-${o.level}`,
              label: `Thinking: ${shortLabel(o.label)}`,
              icon: "brain",
              sub: o.hint,
              run: () => void patchPane(f, { thinking: o.level }),
            }),
          )
        : []),
      {
        id: "theme",
        label: resolvedTheme() === "dark" ? "Switch to light theme" : "Switch to dark theme",
        icon: resolvedTheme() === "dark" ? "sun" : "moon",
        run: () => setPrefs("theme", resolvedTheme() === "dark" ? "light" : "dark"),
      },
      { id: "sidebar", label: prefs.sidebarCollapsed ? "Show sidebar" : "Hide sidebar", icon: "sidebar", hint: `${MOD} B`, run: () => setPrefs("sidebarCollapsed", !prefs.sidebarCollapsed) },
      { id: "settings", label: "Settings", icon: "gear", hint: `${MOD} ,`, run: () => openSettings() },
      { id: "bots", label: "Your bots", icon: "bot", run: () => (state.bots.length ? revealSidebarTab("bots") : openBotEditor()) },
      { id: "voice", label: state.server?.voice ? "Voice typing settings" : "Set up voice typing", icon: "mic", run: () => openSettings("voice") },
      { id: "archived", label: "Archived chats", icon: "archive", run: () => setArchivedOpen(true) },
      { id: "jobs", label: "Scheduled tasks", icon: "clock", run: () => (state.jobs.length ? revealSidebarTab("jobs") : openJobEditor()) },
      { id: "pair", label: "Pair a new device", icon: "phone", run: () => openSettings("devices") },
      { id: "machines", label: "Computers agents can use", icon: "laptop", run: () => openSettings("devices") },
    ];
    if (sid && f) {
      a.splice(9, 0,
        { id: "fork", label: "Branch into a new chat", icon: "fork", run: () => forkAndOpen(sid) },
        ...(canRewind(state.sessions[sid]?.info) && (lastUserSeq(sid) !== null || state.sessions[sid]?.hasOlderHistory)
          ? [{ id: "rewind", label: "Rewind to before your last message", icon: "rewind" as const, run: () => rewindLast(sid, f) }]
          : []),
        { id: "compact", label: "Make room: shorten the older part of the chat (compact)", icon: "compress", run: () => compactSession(sid) },
        { id: "rename", label: "Rename chat", icon: "pencil", run: () => paneAction(f, "rename") },
      );
    }
    const open = f ? workspace.panes[f]?.content : undefined, text = open?.type === "note" || (open?.type === "file" && !/\.(md|markdown)$/i.test(open.file.name));
    if (f && text) a.splice(9, 0,
      ...(open.type === "note" && !isReadOnly(open.noteId) ? [{ id: "replace", label: "Replace in this note…", icon: "swap" as const, hint: touchUi() ? undefined : `${MOD} ${SHIFT} L`, run: () => paneAction(f, "replace") }] : []),
      { id: "line", label: "Go to line…", icon: "hash", hint: touchUi() ? undefined : `${MOD} ${ALT} G`, run: () => paneAction(f, "line") },
    );
    // "+": new tiles of every kind, at once.
    for (const k of SPAWN.slice(1)) a.push({ id: `spawn-${k.kind}`, label: `New ${k.label.toLowerCase()} tile`, icon: k.icon, sub: k.desc, run: () => void spawnTile(k.kind) });
    if (f && fastAvailable(f)) {
      const on = paneSettings(f).fast;
      a.push({ id: "fast", label: on ? "Turn fast mode off" : "Turn fast mode on", icon: "fast", sub: "Quicker replies, uses more credits", run: () => void setPaneFast(f, !on) });
    }
    return a;
  };

  const chatCmd = (i: SessionInfo): Cmd => ({
    id: "s:" + i.id,
    label: sessionLabel(i),
    icon: i.kind === "channel" ? (i.bot_id ? "lock" : "hash") : "chat",
    bot: i.kind === "chat" ? state.bots.find((b) => b.id === i.bot_id) : undefined,
    sub: [i.archived && "Archived", when(i.updated_at)].filter(Boolean).join(" · "),
    run: () => openSession(i.id),
    runAlt: () => openSession(i.id, { here: true }),
  });
  const botCmd = (b: Bot): Cmd => ({
    id: "b:" + b.id,
    label: `Chat with ${b.name}`,
    icon: "bot",
    bot: b,
    sub: `@${b.handle} · ${b.role}`,
    run: () => openBot(b.id),
    runAlt: () => openBot(b.id, { here: true }),
  });
  const placeCmd = (icon: IconName) => (p: Place, i: number): Cmd => ({ id: `${icon}:${i}:${p.text}`, label: around(p.text, needle()), icon, sub: p.home, run: p.open });
  const goTo = (sessionId: string, seq?: number, find?: string) => {
    const go = (opts: OpenOpts) => {
      const pane = openSession(sessionId, opts);
      if (pane && seq) setJumpTarget({ paneId: pane, sessionId, seq, find });
    };
    return { run: () => go({}), runAlt: () => go({ here: true }) };
  };
  const hitCmd = (h: SearchHit): Cmd => ({ id: `h:${h.session_id}`, label: hitTitle(h), icon: "search", sub: hitWhen(h), text: h.snippet, ...goTo(h.session_id, h.seq, h.output ? q().trim() : undefined) });
  const fileCmd = (h: FileHit): Cmd => {
    const { title: label, text } = fileLines(h, needle());
    return { id: `f:${h.file.id}`, label, icon: "file", file: h.file, sub: when(h.file.created_at), text, ...goTo(h.file.session_id!, h.seq) };
  };

  const items = createMemo(() => {
    const words = needle();
    const rank = (label: string) => (words ? nameRank(label, words) : 1);
    const group = (title: string, items: Cmd[], names = items.map((c) => c.label)) =>
      ({ title, items: items.slice(0, only() ? undefined : MOST), rank: Math.max(...names.map(rank)) });
    const commands = group("Commands", best(actions(), (c) => rank(c.label)));
    if (only() === ">") return [commands].filter((g) => g.items.length);
    const bots = only() ? best(state.bots, (b) => Math.max(rank(b.name), rank(b.handle))) : found.bots();
    const botGroup = group("Bots", bots.map(botCmd), bots.flatMap((b) => [b.name, b.handle]));
    if (only()) return [botGroup].filter((g) => g.items.length);
    if (!words) {
      const recent = Object.values(state.sessions).map((s) => s.info)
        .filter((i) => (i.kind === "chat" || i.kind === "channel") && !i.private && !i.archived)
        .sort((a, b) => b.updated_at - a.updated_at).slice(0, 6);
      return [commands, group("Recent chats", recent.map(chatCmd))].filter((g) => g.items.length);
    }
    // The kind with the closest name comes first, a command before a chat of the same rank. What was said stays last.
    const named = [
      commands,
      group("Settings", found.settings().map(placeCmd("gear"))),
      botGroup,
      group("Chats", [...found.chats(), ...found.channels()].map(chatCmd)),
      group("Notes", found.notes().map((n) => ({
        id: "n:" + n.id, label: n.title || "Untitled note", icon: "note", sub: when(n.updated_at), text: found.noteText(n.id),
        run: () => openNote(n.id, { newPane: true }), runAlt: () => openNote(n.id, { here: true }),
      }))),
      group("Remembered", found.remembered().map(placeCmd("bookmark"))),
    ].filter((g) => g.items.length).sort((a, b) => b.rank - a.rank);
    const files = group("Pictures and files", found.files().map(fileCmd)), said = group("Messages", found.messages().map(hitCmd));
    const all = (found.filesFirst() ? [files, ...named, said] : [...named, files, said]).filter((g) => g.items.length);
    if (all.length || found.searching()) return all;
    return [
      group("Commands", actions().filter((c) => scattered(words, c.label))),
      group("Chats", Object.values(state.sessions).map((s) => s.info)
        .filter((i) => (i.kind === "chat" || i.kind === "channel") && !i.private && !i.archived && scattered(words, sessionLabel(i))).map(chatCmd)),
      group(SOME, found.some().map(hitCmd)),
    ].filter((g) => g.items.length);
  });
  const flat = createMemo(() => items().flatMap((g) => g.items));

  createEffect(on(q, () => setSel(0)));

  const run = (c: Cmd, alt = false) => {
    close();
    (alt && c.runAlt ? c.runAlt : c.run)();
  };

  const onKey = (e: KeyboardEvent) => {
    const n = flat().length;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSel((i) => (i + 1) % Math.max(1, n));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSel((i) => (i - 1 + n) % Math.max(1, n));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const c = flat()[sel()];
      if (c) run(c, e.ctrlKey || e.metaKey);
    }
  };

  createEffect(() => {
    const i = sel();
    list?.querySelector(`[data-idx="${i}"]`)?.scrollIntoView({ block: "nearest" });
  });

  return (
    <Modal onClose={close} title="Command palette" size="md" class="palette" hideHeader>
      <div class="palette-input">
        <Icon name="search" size={18} />
        <input
          value={q()}
          onInput={(e) => setQ(e.currentTarget.value)}
          onKeyDown={onKey}
          spellcheck={false}
          placeholder="Search everything or run a command"
          aria-label="Command"
          autofocus
        />
        <Show when={found.searching()}>
          <Spinner size={14} />
        </Show>
        <Show when={!touch}>
          <kbd>Esc</kbd>
        </Show>
      </div>
      <div class="palette-list" ref={list} role="listbox">
        <Show when={flat().length} fallback={<div class="empty-state small"><p class="muted">{found.searching() ? "Searching…" : found.failed() ? UNREAD : "No results"}</p></div>}>
          <For each={items()}>
            {(g) => (
              <div class="palette-group">
                <div class="menu-heading">{g.title}</div>
                <For each={g.items}>
                  {(c) => {
                    const idx = () => flat().indexOf(c);
                    return (
                      <button
                        type="button"
                        role="option"
                        class="palette-item"
                        data-idx={idx()}
                        classList={{ active: sel() === idx() }}
                        aria-selected={sel() === idx()}
                        onMouseMove={() => setSel(idx())}
                        onClick={(e) => run(c, e.ctrlKey || e.metaKey)}
                      >
                        <span class="palette-lead">
                          <Show when={c.bot} fallback={c.file ? <Still file={c.file} /> : <Icon name={c.icon} size={16} />}>
                            <BotAvatar bot={c.bot} size={18} />
                          </Show>
                        </span>
                        <Show when={c.text} fallback={<>
                          <span class="palette-label"><Snippet text={c.label} query={needle()} raw /></span>
                          <Show when={c.sub}>
                            <span class="palette-sub">{c.sub}</span>
                          </Show>
                        </>}>
                          <FoundText title={c.label} when={c.sub} text={c.text} query={needle()} said={c.id.startsWith("h:")} />
                        </Show>
                        <Show when={c.hint && !touch}>
                          <kbd>{c.hint}</kbd>
                        </Show>
                      </button>
                    );
                  }}
                </For>
              </div>
            )}
          </For>
          <Show when={found.failed()}><div class="menu-heading">{UNREAD}</div></Show>
        </Show>
      </div>
      <div class="palette-foot" hidden={touch}>
        <span>
          <kbd>↑</kbd>
          <kbd>↓</kbd> move
        </span>
        <span>
          <kbd>↵</kbd> open
        </span>
        <span>
          <kbd>{MOD} ↵</kbd> in the selected tile
        </span>
        <span>
          <kbd>&gt;</kbd> commands
        </span>
        <span>
          <kbd>@</kbd> bots
        </span>
      </div>
    </Modal>
  );
}
