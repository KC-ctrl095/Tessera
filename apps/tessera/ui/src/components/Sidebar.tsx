import { scrollBehavior } from "../lib/motion";
import { For, Match, Show, Switch, createEffect, createMemo, createSignal, on, onCleanup, onMount, type JSX } from "solid-js";
import type { Job } from "../proto/Job";
import type { SessionInfo } from "../proto/SessionInfo";
import { chatMenuItems } from "../lib/actions";
import { apart, dayGroup, listOrder, nameLines } from "../lib/chatList";
import { chatState, stateWords } from "../lib/chatState";
import { heldBy } from "../lib/held";
import { clock } from "../lib/sharedClock";
import { dragItem, dropHint } from "../lib/dragState";
import { prefs, setPrefs, tallRows } from "../lib/prefs";
import { allNeeds, botById, chatInfo, isBusy, needsYou, refreshArchived, state } from "../lib/store";
import {
  openSettings,
  setArchivedOpen,
  drawerSearch,
  setDrawerOpen,
  setPaletteOpen,
} from "../lib/ui";
import { markNotesSeen, unseenNotes } from "../lib/notesSeen";
import { updateNews } from "../lib/updateState";
import { lsGet, lsSet, plural, startOfToday } from "../lib/util";
import { timeOf, when } from "../lib/when";
import { BP_TILE, hasDraft, hasRoom, onScreen, openBot, openSession, paneShowing, usedWorkspaces, workspace, type OpenOpts } from "../lib/workspace";
import { AvatarStack, BotAvatar, botBusy, botState, dmLabel, sessionLabel } from "./bots";
import { onDemand } from "../lib/onDemand";
import { PartError } from "./PartError";
import { StateLine, StateSign, sinceWords } from "./StateLine";
import { ConnectionBadge } from "./Connection";
import { Brand, Icon, Logo, Spinner, Tessellate, type IconName } from "./icons";
import { WindowedRows } from "./WindowedRows";
import { closeMenu, longPress, openMenu, useBackToClose, type MenuItem } from "./primitives";
import { MOD, WorkspaceStrip } from "./TopBar";
import { openNewMenu } from "./NewMenu";
import { NotificationBell } from "./NotificationBell";
import { openMosaics } from "../lib/mosaicsPage";
// Answers agents' requests to look at a whiteboard tile on this screen.
import "../lib/snapshot";
import "../styles/sidebar.css";

// The Chats view and the tab badges do not need these rows or their menus.
const extras = onDemand(() => import("./SidebarExtras"), "SidebarExtras");
const edge = onDemand(() => import("./SidebarEdge"));

// ── tabs ─────────────────────────────────────────────────────────────────
// One section at a time, chosen in a row of tabs under the search box, so a
// long chat history never pushes the rest out of reach. The section shown
// gets the sidebar's whole height. The choice is remembered per device.

export type SidebarTab = "chats" | "bots" | "channels" | "jobs" | "notes";
const TABS: { id: SidebarTab; label: string; icon: IconName }[] = [
  { id: "chats", label: "Chats", icon: "chat" },
  { id: "bots", label: "Bots", icon: "bot" },
  { id: "channels", label: "Channels", icon: "hash" },
  { id: "jobs", label: "Scheduled", icon: "clock" },
  { id: "notes", label: "Notes", icon: "note" },
];
type Section = (typeof TABS)[number];
/** How much a search found in each section. */
export type FoundCounts = Record<SidebarTab, number> & { searching: boolean };
const primary = TABS.slice(0, 2);
const secondary = TABS.slice(2);
const TAB_KEY = "tessera.sidebar.tab";
const isTab = (v: unknown): v is SidebarTab => TABS.some((t) => t.id === v);
const [tab, setTab] = createSignal<SidebarTab>(((v) => (isTab(v) ? v : "chats"))(lsGet<unknown>(TAB_KEY, "chats")));
/** The sidebar's section on screen. */
export const sidebarTab = tab;
/** Show one section of the sidebar (remembered on this device). */
export function showSidebarTab(t: SidebarTab) {
  setTab(t);
  lsSet(TAB_KEY, t);
}

/** Bring the sidebar into view at one section: the drawer on phones and narrow windows, else the sidebar itself. */
export function revealSidebarTab(t: SidebarTab) {
  showSidebarTab(t);
  if (workspace.mode() !== "tile" || window.innerWidth < BP_TILE) setDrawerOpen(true);
  else setPrefs("sidebarCollapsed", false);
}

/** Height of a section label in the chat list, and beside a name what isn't its own: edges, options, and the mark in front of some (see sidebar.css, layout.css). */
const SUB_H = 32, BESIDE = 72, LEAD = 26;
/** A mark stands in front of its name: a bot's face, a channel's, a private chat's, a branch's. */
const led = (s: SessionInfo) => s.kind === "channel" || s.private || (s.kind === "chat" && !!s.parent_id) || !!botById(s.bot_id);

/** A chat picked here stands beside the others where there is room for it, else in the place of the one that is looked at. */
const placement = (): OpenOpts => ({ newPane: true });

/** It goes on there without the person. */
const works = (id: string | null | undefined) => !!id && isBusy(state.sessions[id]?.info) && !needsYou(id);
/** Its last run needs a look: it failed, stopped short, or the server stopped under it. */
const jobFailed = (j: Job) => ["error", "paused", "interrupted"].includes(j.last_status ?? "");

/** The chat list, flattened: headings and rows. `pin`: its place among the pinned ones; `day`: its heading is its day. */
type ChatItem = { k: "sub"; label: string } | { k: "row"; s: SessionInfo; pin?: number; day: boolean };
const NEEDS = { label: "Needs you", from: Infinity }, PINNED = { label: "Pinned", from: Infinity };

/** Where the list was when it was closed, and what waited for the person then. */
let left: { tab: SidebarTab; top: number; asking: string[] } | undefined;
const asking = () => allNeeds().map((i) => `${i.id} ${chatState(i.id)?.since}`);

export function Sidebar(props: { variant: "full" | "drawer" }) {
  const [query, setQuery] = createSignal(props.variant === "drawer" ? drawerSearch.next : "");
  // Back from a chat found here leads to the search again.
  if (props.variant === "drawer") {
    createEffect(() => (drawerSearch.now = query()));
    onCleanup(() => (drawerSearch.now = drawerSearch.next = ""));
  }
  const [found, setFound] = createSignal<FoundCounts | null>(null);
  const [rowH, setRowH] = createSignal(40);
  /** On how many lines a chat's name stands, where rows grow with it. */
  const [nameRows, setNameRows] = createSignal<(s: SessionInfo) => 1 | 2>(() => 1);
  let searchInput!: HTMLInputElement;
  let scroller!: HTMLDivElement, foot!: HTMLDivElement;
  const ids = (t: SidebarTab) => ({ tab: `sb-tab-${props.variant}-${t}`, panel: `sb-panel-${props.variant}` });

  const closeDrawer = () => props.variant === "drawer" && setDrawerOpen(false);
  const q = () => query().trim().toLowerCase();

  const infos = createMemo(() => Object.values(state.sessions).map((s) => s.info));
  /** What waits for the person stands on top, wherever it is from: a scheduled run, a channel, the archive. */
  const waiting = createMemo(() => new Set(allNeeds().map((i) => i.id)));
  const allChats = createMemo(() => allNeeds().concat(
    infos()
      .filter((i) => (i.kind === "chat" || (i.kind === "job" && i.pinned)) && !i.archived && !i.private && !waiting().has(i.id))
      .sort(listOrder),
  ));
  /** Private chats live only in the server's memory; they are listed, never searched. */
  const privates = createMemo(() =>
    infos()
      .filter((i) => i.private && i.kind === "chat" && !waiting().has(i.id))
      .sort((a, b) => b.updated_at - a.updated_at),
  );
  const channels = createMemo(() => infos().filter((i) => i.kind === "channel" && !i.archived));
  const current = tab;
  // The section it was left at comes with the first load, before its rows are known.
  if (current() !== "chats") void extras.load();
  // The way to the archive shows once there is one: fetched once the list is in, when idle.
  createEffect(() => {
    if (!state.sessionsLoaded || state.archived) return;
    const later = typeof requestIdleCallback === "function" ? (f: () => void) => requestIdleCallback(f, { timeout: 4000 }) : (f: () => void) => setTimeout(f, 1500);
    later(() => void (state.archived ? null : refreshArchived().catch(() => {})));
  });
  // The headings follow the calendar.
  const today = createMemo(() => startOfToday(clock()));
  const alike = createMemo(() => apart(allChats().map(sessionLabel)));
  onCleanup(() => { left = q() ? undefined : { tab: tab(), top: scroller.scrollTop, asking: asking() }; });
  /** Nothing moves under a pointer or a finger: the list sorts itself when they leave. */
  const held = heldBy(() => scroller);

  /** What waits, the pinned chats and the days share one windowed list. */
  // Items keep their identity between updates, so only rows that change re-render.
  const rowItems = new Map<string, ChatItem>();
  const subItems = new Map<string, ChatItem>();
  const chatItems = createMemo((before: ChatItem[]) => {
    const out: ChatItem[] = [];
    let group: { label: string; from: number } | undefined;
    const seen = new Set<string>();
    for (const s of allChats()) {
      const next = waiting().has(s.id) ? NEEDS : s.pinned ? PINNED : group && s.updated_at >= group.from ? group : dayGroup(s.updated_at, today());
      if (next !== group) {
        if (!subItems.has(next.label)) subItems.set(next.label, { k: "sub", label: next.label });
        out.push(subItems.get(next.label)!);
        group = next;
      }
      let it = rowItems.get(s.id);
      const pin = s.pinned ? s.pin_order ?? s.created_at : undefined, day = /^(To|Yester)day$/.test(group!.label);
      if (!it || (it.k === "row" && (it.s !== s || it.pin !== pin || it.day !== day))) rowItems.set(s.id, (it = { k: "row", s, pin, day }));
      seen.add(s.id);
      out.push(it);
    }
    for (const id of rowItems.keys()) if (!seen.has(id)) rowItems.delete(id);
    if (!held() || !before.length) return out;
    // While somebody is on it only what they do themselves shows at once: a pin, the archive, a chat deleted.
    const still = before.map((it) => it.k === "sub" ? it : rowItems.get(it.s.id) ?? (chatInfo(it.s.id) && !it.s.archived ? it : undefined));
    return still.every((it, i) => it && (it.k === "sub" || it.pin === (before[i] as typeof it).pin)) ? still as ChatItem[] : out;
  }, []);
  const itemHeight = (it: ChatItem) =>
    tallRows() ? (it.k === "sub" ? 2.4 : 1.2 * nameRows()(it.s) + 2) * prefs.fontSize : it.k === "sub" ? SUB_H : rowH();

  // ── what each tab says about itself ──
  const status = createMemo(() => {
    const chatInfos = infos().filter((i) => i.kind === "chat" && !i.archived);
    return {
      // (Whatever waits for the person stands on top of the chats: no other section says it once more, or that it works.)
      chats: { need: allNeeds().length, busy: chatInfos.some((i) => isBusy(i) && !i.internal) },
      bots: { busy: state.bots.some((b) => works(botBusy(b.id))) },
      channels: { busy: channels().some((i) => works(i.id)) },
      jobs: { busy: state.jobs.some((j) => works(j.last_session)), failed: state.jobs.some((j) => j.enabled && jobFailed(j)) },
      notes: { busy: false, fresh: unseenNotes() },
    } as Record<SidebarTab, { need?: number; busy: boolean; failed?: boolean; fresh?: number }>;
  });
  /** Matches per tab while searching. */
  const matches = (t: SidebarTab) => found()?.[t] ?? 0;

  // The notes list on screen: its news is seen.
  createEffect(() => {
    if (current() === "notes" && !q()) markNotesSeen();
  });
  // A fresh tab starts at the top, and so does what a search found, and the list after it.
  createEffect(
    on(tab, () => {
      if (scroller && !q()) scroller.scrollTop = 0;
    }, { defer: true }),
  );
  createEffect(on(q, () => (scroller.scrollTop = 0), { defer: true }));
  // Row height follows density, the size of text and touch (the CSS variable), from text size Large on the names.
  const readRowH = () => {
    if (!scroller) return;
    const css = getComputedStyle(scroller), v = parseFloat(css.getPropertyValue("--chat-h"));
    if (Number.isFinite(v) && v > 0) setRowH(v);
    if (!tallRows()) return;
    const font = `${0.875 * prefs.fontSize}px ${css.fontFamily}`, room = scroller.clientWidth - BESIDE;
    const [bare, marked] = [nameLines(font, room), nameLines(font, room - LEAD)];
    setNameRows(() => (s: SessionInfo) => (led(s) ? marked : bare)(sessionLabel(s)));
  };
  onMount(() => {
    readRowH();
    // Opened again, the list is where it was left, unless something new waits on top.
    if (left?.tab === tab() && !q() && !asking().some((x) => !left!.asking.includes(x))) scroller.scrollTop = left.top;
    const sized = new ResizeObserver(readRowH);
    sized.observe(scroller);
    onCleanup(() => sized.disconnect());
  });
  createEffect(on(() => [prefs.density, prefs.fontSize], () => requestAnimationFrame(readRowH), { defer: true }));

  const pickTab = (t: SidebarTab) => {
    // Pressed again, Chats goes back to the top, where what waits for the person stands.
    if (t === "chats" && tab() === t && !q()) scroller.scrollTo({ top: 0, behavior: scrollBehavior() });
    showSidebarTab(t);
    // Searching shows every section: jump to this one.
    if (q()) {
      const jump = () => requestAnimationFrame(() => {
        if (q() && tab() === t) scroller?.querySelector(`[data-group="${t}"]`)?.scrollIntoView({ block: "start", behavior: scrollBehavior() });
      });
      if (extras.get()) jump();
      else void extras.load().then(jump);
    }
  };
  const [moreOpen, setMoreOpen] = createSignal(false);
  const moreId = `sb-tab-${props.variant}-more`;
  let picker!: HTMLDivElement, moreButton!: HTMLButtonElement;
  const moreTab = () => secondary.find(t => t.id === current());
  const hint = (t: Section) => {
    const x = status()[t.id];
    const bits: string[] = [];
    if (q()) bits.push(plural(matches(t.id), "match", "matches"));
    if (x.need) bits.push(`${x.need} need${x.need === 1 ? "s" : ""} you`);
    if (x.busy) bits.push(t.id === "jobs" ? "running" : "working");
    if (x.failed) bits.push("a run failed");
    if (x.fresh) bits.push(`${x.fresh} new from agents`);
    return bits.length ? `${t.label} · ${bits.join(", ")}` : t.label;
  };
  const moreHint = () => `More · ${secondary.map(hint).join(", ")}`;
  /**
   * A tab's sign, in a place of its own beside the word: look here (it waits for the person, or
   * something failed), or it works. More speaks for all its sections, but under the name of one only for that.
   * The open one has none: its list says it.
   */
  const TabSign = (p: { of: Section[] }) => {
    const any = (k: "need" | "failed" | "busy") => p.of.some((t) => t.id !== current() && status()[t.id][k]);
    return (
      <span class="sb-tab-sign">
        <Show when={q()} fallback={
          <Switch>
            <Match when={any("need") || any("failed")}><span class="sq sq-approval" /></Match>
            <Match when={any("busy")}><Tessellate size={6} class="sb-tab-busy" /></Match>
          </Switch>
        }><span class="sb-tab-n">{p.of.reduce((n, t) => n + matches(t.id), 0)}</span></Show>
      </span>
    );
  };
  const closeMore = () => { setMoreOpen(false); moreButton.focus({ preventScroll: true }); };
  createEffect(() => { if (moreOpen()) onCleanup(useBackToClose(closeMore)); });
  const showMore = (last = false) => {
    setMoreOpen(true);
    const t = last ? secondary[secondary.length - 1] : moreTab() ?? secondary[0];
    document.getElementById(ids(t.id).tab)?.focus({ preventScroll: true });
  };
  createEffect(() => {
    if (!moreOpen()) return;
    const outside = (e: Event) => {
      if (!picker.contains(e.target as Node)) setMoreOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      closeMore();
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    document.addEventListener("keydown", escape, true);
    onCleanup(() => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      document.removeEventListener("keydown", escape, true);
    });
  });
  /** With the keyboard the list is one stop: the arrows go from row to row, the one to the right opens a row's options. */
  const stops = () => Array.from(scroller.querySelectorAll<HTMLElement>("button:not(.srow-more)"));
  /** Into it, at the chat on the screen, else at the first row in view. */
  const enterList = (e: KeyboardEvent) => {
    const { top, bottom } = scroller.getBoundingClientRect();
    const seen = stops().filter((b) => { const r = b.getBoundingClientRect(); return r.top >= top && r.bottom <= bottom; });
    const to = seen.find((b) => b.closest(".active")) ?? seen[0];
    if (!to) return;
    e.preventDefault();
    to.focus();
  };
  const onListKey = (e: KeyboardEvent) => {
    const at = e.target as HTMLElement, options = at.matches(".srow-more");
    if (!at.matches("button") || e.altKey || e.ctrlKey || e.metaKey) return;
    const all = stops(), i = all.indexOf(options ? at.parentElement!.querySelector<HTMLElement>("button")! : at);
    switch (e.key) {
      case "ArrowDown": all[i + 1]?.focus(); break;
      case "ArrowUp": all[i - 1]?.focus(); break;
      case "Home":
      case "End":
        scroller.scrollTop = e.key === "Home" ? 0 : scroller.scrollHeight;
        // (Its rows are drawn with the next frame.)
        requestAnimationFrame(() => requestAnimationFrame(() => stops().at(e.key === "Home" ? 0 : -1)?.focus()));
        break;
      case "ArrowRight": if (!options) at.parentElement!.querySelector<HTMLElement>(".srow-more")?.click(); break;
      case "Tab": (e.shiftKey ? picker : foot).querySelector<HTMLElement>('button:not([tabindex="-1"])')?.focus(); break;
      default: return;
    }
    e.preventDefault();
  };
  const onTabKey = (e: KeyboardEvent) => {
    if (e.key === "Tab" && !e.shiftKey && !moreOpen()) return enterList(e);
    const buttons = Array.from(picker.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const i = buttons.indexOf(e.target as HTMLButtonElement);
    if (e.target === moreButton && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      showMore(e.key === "ArrowUp");
      return;
    }
    const to = e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 : null;
    if (to === null) return;
    e.preventDefault();
    const next = buttons[(to + buttons.length) % buttons.length];
    if (next !== moreButton) next.click();
    next.focus();
  };
  const onMenuKey = (e: KeyboardEvent) => {
    const items = Array.from(picker.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]'));
    const i = items.indexOf(e.target as HTMLButtonElement);
    const to = e.key === "ArrowDown" ? i + 1 : e.key === "ArrowUp" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : null;
    if (to === null) return;
    e.preventDefault();
    items[(to + items.length) % items.length].focus();
  };
  const SectionButton = (p: { t: Section; menu?: boolean }) => {
    const t = p.t;
    const selected = () => current() === t.id;
    return (
      <button type="button" class="sb-tab" id={ids(t.id).tab} role={p.menu ? "menuitemradio" : "tab"}
        classList={{ on: selected(), empty: !!q() && !matches(t.id) }} aria-selected={p.menu ? undefined : selected()}
        aria-checked={p.menu ? selected() : undefined} aria-controls={ids(t.id).panel}
        aria-label={hint(t)} data-tip={hint(t) === t.label ? undefined : hint(t)} tabIndex={!p.menu && selected() ? 0 : -1}
        onClick={() => { pickTab(t.id); if (p.menu) closeMore(); else setMoreOpen(false); }}>
        <Show when={p.menu}><Icon name={t.icon} size={15} /></Show>
        <span class="sb-tab-label">{t.label}</span>
        <Show when={p.menu && !q() && status()[t.id].fresh}>{(n) => <span class="sb-tab-badge fresh">{n()}</span>}</Show>
        <TabSign of={[t]} />
      </button>
    );
  };

  const open = (id: string) => {
    openSession(id, placement());
    closeDrawer();
  };
  /** The ⋯ menu's other way to open: into the selected tile, or where a press does that, beside it (on a phone, one tile further). */
  const otherPlace = (go: (opts: OpenOpts) => unknown): MenuItem =>
    hasRoom()
      ? { label: "Open in selected tile", icon: "swap", onSelect: () => (go({}), closeDrawer()) }
      : { ...(workspace.mode() === "mobile" ? { label: "Open in a new tile", icon: "addTile" } : { label: "Open beside", icon: "splitRight" }), onSelect: () => (go({ beside: true }), closeDrawer()) };

  const focused = () => {
    const f = workspace.focused();
    return f ? workspace.panes[f]?.content : undefined;
  };
  const focusedSession = () => {
    const c = focused();
    return c?.type === "chat" ? c.sessionId : null;
  };
  const focusedNote = () => {
    const c = focused();
    return c?.type === "note" ? c.noteId : null;
  };

  const menuFor = (s: SessionInfo): MenuItem[] => [otherPlace((o) => openSession(s.id, o)), { separator: true }, ...chatMenuItems(s)];

  const SessionRow = (p: { s: SessionInfo; title?: (name: string) => JSX.Element; day?: boolean }) => {
    const lp = longPress((x, y) => openMenu({ x, y }, menuFor(p.s)));
    const bot = () => (p.s.kind === "chat" || p.s.kind === "job" ? botById(p.s.bot_id) : undefined);
    const dm = () => p.s.kind === "channel" && !!p.s.bot_id;
    const room = () => p.s.kind === "channel" && !p.s.bot_id;
    /** What it is doing: its second line, where there is something to say. */
    const now = createMemo(() => chatState(p.s.id));
    /** The few words a row may carry: what was typed here and never sent, and at rest its time. */
    const words = () => [
      hasDraft(p.s.id) && !onScreen(p.s.id) && "Draft",
      p.s.archived && "Archived",
      !now() && (p.day ? timeOf : when)(p.s.updated_at),
    ].filter(Boolean).join(" · ");
    const label = () => sessionLabel(p.s);
    /** Its end is kept where the row has one line, and only beside a beginning one can read: else the name is cut once, at its end (layout.css). */
    const parts = () => (p.title || tallRows() ? undefined : alike().get(label()));
    /** Another pinned chat is being dragged here. */
    const dropping = (after: boolean) => { const h = dropHint(); return !!h && "pin" in h && h.pin === p.s.id && h.after === after; };
    /** Forks and "(rewound)" copies: which chat this one branched from. */
    const branchedFrom = () => {
      if (p.s.kind !== "chat" || !p.s.parent_id) return null;
      const parent = chatInfo(p.s.parent_id);
      return parent ? `Branched from “${sessionLabel(parent)}”` : "Branched from a chat that's no longer here";
    };
    return (
      <li
        class="srow srow-chat"
        classList={{ active: focusedSession() === p.s.id, shown: !!paneShowing(p.s.id), dm: dm(), private: p.s.private, says: !!now(), news: now()?.kind === "done", "drop-before": dropping(false), "drop-after": dropping(true) }}
        style={{ "--lines": p.title ? undefined : nameRows()(p.s) }}
        data-pin={p.s.pinned && !q() ? p.s.id : undefined}
        onContextMenu={(e) => {
          e.preventDefault();
          openMenu({ x: e.clientX, y: e.clientY }, menuFor(p.s));
        }}
        {...lp}
        onPointerDown={(e) => {
          lp.onPointerDown(e);
          dragItem(e, { kind: "session", id: p.s.id }, sessionLabel(p.s), closeMenu);
        }}
      >
        <button
          type="button"
          class="srow-main"
          onClick={() => open(p.s.id)}
          onAuxClick={(e) => e.button === 1 && open(p.s.id)}
          aria-label={dm() ? `${dmLabel(p.s)} (private, read-only)` : [sessionLabel(p.s), words(), stateWords(now()), sinceWords(now(), p.day)].filter(Boolean).join(", ")}
          title={dm() ? "Private conversation between bots, read-only" : [branchedFrom(), stateWords(now()) || p.s.preview || sessionLabel(p.s)].filter(Boolean).join("\n")}
        >
          <Show when={led(p.s)}>
            <span class="srow-lead">
              <Show when={bot()} fallback={<Icon name={room() ? "hash" : p.s.private ? "veil" : dm() ? "lock" : "fork"} size={14} />}>
                <BotAvatar bot={bot()} size={18} />
              </Show>
            </span>
          </Show>
          <span class="srow-text">
            <span class="srow-name">
              <Show when={parts()} fallback={<span class="srow-title">{p.title ? p.title(label()) : label()}</span>}>
                {(two) => <span class="srow-title apart" data-whole={label()}><span><span>{two()[0]}</span><span>{two()[1]}</span></span></span>}
              </Show>
              <Show when={room()}>
                <AvatarStack ids={p.s.members} size={15} max={3} />
              </Show>
              <Show when={words()}>
                <span class="srow-meta">{words()}</span>
              </Show>
            </span>
            <Show when={now()}>{(s) => <StateLine of={s()} day={p.day} />}</Show>
          </span>
        </button>
        <button
          type="button"
          class="icon-btn sm srow-more"
          aria-label={`Options for ${sessionLabel(p.s)}`}
          aria-haspopup="menu"
          onClick={(e) => openMenu(e.currentTarget, menuFor(p.s), "bottom-end")}
        >
          <Icon name="more" size={15} />
        </button>
      </li>
    );
  };

  const ChatsPanel = () => (
    <>
      <Show when={privates().length}>
        <div class="sb-sub private">Private · this device only, in memory</div>
        <ul class="srows">
          <For each={privates()}>{(s) => <SessionRow s={s} />}</For>
        </ul>
      </Show>
      <Show
        when={allChats().length}
        fallback={
          <Show when={!privates().length}>
            <p class="sb-empty sb-first">Your chats will be kept here.</p>
          </Show>
        }
      >
        <WindowedRows items={chatItems()} scroller={() => scroller} height={itemHeight}>
          {(it) => (it.k === "sub" ? <li class="sb-sub vsub">{it.label}</li> : <SessionRow s={it.s} day={it.day} />)}
        </WindowedRows>
      </Show>
    </>
  );

  const Extras = (p: { kind: "bots" | "channels" | "jobs" | "notes" | "search" }) => {
    void extras.load();
    return <Show when={extras.get()} fallback={<Show when={extras.error()} fallback={<p class="sb-empty" role="status">Loading…</p>}>
      <PartError error={extras.error()} retry={extras.retry} />
    </Show>}>{(m) => {
      const { BotsView, ChannelsView, JobsView, NoNotes, NotesList, SearchView } = m();
      const common = { closeDrawer, placement, variant: props.variant, focusedSession, otherPlace, jobFailed };
      if (p.kind === "bots") return <BotsView {...common} head />;
      if (p.kind === "channels") return <ChannelsView {...common} channels={channels()} SessionRow={SessionRow} />;
      if (p.kind === "jobs") return <JobsView {...common} head />;
      if (p.kind === "notes") return <NotesList onPick={closeDrawer} focusedNote={focusedNote()} none={<NoNotes {...common} />} />;
      return <SearchView {...common} query={q()} open={current()} focusedNote={focusedNote()} SessionRow={SessionRow} onFound={setFound} />;
    }}</Show>;
  };

  return (
    <nav class="sidebar" classList={{ drawer: props.variant === "drawer" }} aria-label="Sidebar" onPointerEnter={edge.load} onFocusIn={edge.load}
      style={{ width: props.variant === "full" && prefs.sidebarWidth ? `min(${prefs.sidebarWidth}px, 40vw)` : undefined }}>
      <div class="sb-top">
        <Brand size={18} class="sb-brand" />
        {/* (A phone's pencil makes a chat: the rest is here, or behind the pencil when it is held.) */}
        <Show when={workspace.mode() === "mobile"}>
          <button type="button" class="icon-btn sb-plus" aria-label="More new things" aria-haspopup="menu" onClick={(e) => openNewMenu(e.currentTarget, closeDrawer)}>
            <Icon name="plus" size={18} />
          </button>
        </Show>
        <button type="button" class="icon-btn sb-toggle" aria-label={props.variant === "drawer" ? "Close sidebar" : "Hide sidebar"}
          data-tip={props.variant === "drawer" ? "Close sidebar" : "Hide sidebar"} data-kbd={props.variant === "drawer" ? undefined : `${MOD} B`}
          onClick={() => props.variant === "drawer" ? closeDrawer() : setPrefs("sidebarCollapsed", true)}>
          <Icon name={props.variant === "drawer" ? "x" : "sidebar"} size={18} />
        </button>
      </div>

      <label class="sb-search">
        <Icon name="search" size={15} />
        <input
          ref={searchInput}
          type="search"
          spellcheck={false}
          placeholder="Search everything"
          value={query()}
          aria-label="Search chats, bots, notes and messages"
          onInput={(e) => setQuery(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setQuery("");
              searchInput.blur();
            }
          }}
        />
        <Show when={found()?.searching}>
          <Spinner size={13} />
        </Show>
        <Show when={query()}>
          {/* (The cursor stays where it was: what is typed next is the next search.) */}
          <button type="button" class="icon-btn sm" aria-label="Clear search" onMouseDown={(e) => e.preventDefault()} onClick={() => { setQuery(""); searchInput.focus(); }}>
            <Icon name="x" size={13} />
          </button>
        </Show>
      </label>

      {/* Phones: the mosaics, once there are two (a new one is made with New → More → Mosaic). */}
      <Show when={props.variant === "drawer" && workspace.mode() !== "tile" && usedWorkspaces().length > 1}>
        <div class="sb-ws">
          <WorkspaceStrip onPick={closeDrawer} />
          <button
            type="button"
            class="sb-ws-all"
            onClick={() => {
              closeDrawer();
              openMosaics();
            }}
          >
            <Icon name="workspaces" size={14} /> All
          </button>
        </div>
      </Show>

      <div class="sb-section-picker" ref={picker}>
        <div class="sb-tabs" role="tablist" aria-label="Sidebar sections" classList={{ searching: !!q() }} onKeyDown={onTabKey}>
          <For each={primary}>{t => <SectionButton t={t} />}</For>
          <button type="button" id={moreId} ref={moreButton} role="tab" class="sb-tab sb-more"
            classList={{ on: !!moreTab() }} aria-selected={!!moreTab()} aria-haspopup="menu" aria-expanded={moreOpen()}
            aria-controls={moreOpen() ? `${moreId}-menu` : ids(current()).panel}
            aria-label={moreHint()} data-tip={moreHint()} tabIndex={moreTab() ? 0 : -1}
            onClick={() => moreOpen() ? closeMore() : showMore()}>
            <span class="sb-tab-label">{moreTab()?.label ?? "More"}</span>
            <Icon name="chevronDown" size={13} />
            <TabSign of={moreTab() ? [moreTab()!] : secondary} />
          </button>
        </div>
        <Show when={moreOpen()}>
          <div class="sb-more-menu" role="menu" aria-label="More sections" id={`${moreId}-menu`} onKeyDown={onMenuKey}>
            <For each={secondary}>{t => <SectionButton t={t} menu />}</For>
            <Show when={state.archived?.some((s) => !s.private)}>
              <div class="menu-sep" role="separator" />
              <button type="button" class="sb-tab sb-archived" role="menuitem" tabIndex={-1} onClick={() => { closeMore(); setArchivedOpen(true); }}>
                <Icon name="archive" size={15} />
                <span class="sb-tab-label">Archived chats</span>
              </button>
            </Show>
          </div>
        </Show>
      </div>

      <div ref={scroller} class="sb-scroll" role="tabpanel" onKeyDown={onListKey} id={ids(current()).panel} aria-labelledby={moreTab() ? moreId : ids(current()).tab}>
        <Show
          when={state.sessionsLoaded}
          fallback={
            <div class="sb-loading" aria-busy="true">
              <div class="sk" />
              <div class="sk w70" />
              <div class="sk w80" />
              <div class="sk w60" />
            </div>
          }
        >
          <Show when={!q()} fallback={<Extras kind="search" />}>
            <Switch>
              <Match when={current() === "chats"}>
                <ChatsPanel />
              </Match>
              <Match when={current() === "bots"}>
                <Extras kind="bots" />
              </Match>
              <Match when={current() === "channels"}>
                <Extras kind="channels" />
              </Match>
              <Match when={current() === "jobs"}>
                <Extras kind="jobs" />
              </Match>
              <Match when={current() === "notes"}>
                <Extras kind="notes" />
              </Match>
            </Switch>
          </Show>
        </Show>
      </div>

      <div class="sb-foot" ref={foot}>
        <button type="button" class="sb-settings" classList={{ "has-news": updateNews() }} aria-label={settingsLabel()} data-tip="Settings" data-kbd={`${MOD} ,`}
          onKeyDown={(e) => e.key === "Tab" && e.shiftKey && enterList(e)} onClick={() => openSettings()}>
          <Icon name="gear" size={16} /> Settings
        </button>
        <Show when={workspace.mode() === "mobile"}>
          <NotificationBell class="icon-btn" />
        </Show>
        <ConnectionBadge summary />
      </div>
      <Show when={props.variant === "full" && edge.get()}>{(m) => { const { SidebarEdge } = m(); return <SidebarEdge />; }}</Show>
    </nav>
  );
}

const settingsLabel = () => (updateNews() ? "Settings, a new version is ready" : "Settings");

/** Narrow icon rail shown when the desktop sidebar is collapsed. */
export function Rail() {
  return (
    <nav class="rail" aria-label="Sidebar (collapsed)">
      <button type="button" class="rail-logo head-menu" aria-label="Show sidebar" data-tip="Show sidebar" data-kbd={`${MOD} B`} onClick={() => setPrefs("sidebarCollapsed", false)}>
        <Logo size={22} />
      </button>
      <button type="button" class="icon-btn" aria-label="Search" data-tip="Search" data-kbd={`${MOD} K`} onClick={() => setPaletteOpen(true)}>
        <Icon name="search" />
      </button>
      <span class="rail-sep" />
      <For each={state.bots}>
        {(b) => (
          <button
            type="button"
            class="icon-btn rail-bot"
            aria-label={`Chat with ${b.name}`}
            data-tip={b.name}
            onPointerDown={(e) => dragItem(e, { kind: "bot", id: b.id }, b.name)}
            onClick={() => openBot(b.id, placement())}
          >
            <BotAvatar bot={b} size={24} />
            <Show when={botState(b.id)}>{(s) => <span class="rail-busy"><StateSign of={s().kind} tab /></span>}</Show>
          </button>
        )}
      </For>
      <span class="spacer" />
      <ConnectionBadge compact />
      <button type="button" class="icon-btn" classList={{ "has-news": updateNews() }} aria-label={settingsLabel()} data-tip="Settings" onClick={() => openSettings()}>
        <Icon name="gear" />
      </button>
    </nav>
  );
}
