import { For, Show, batch, createEffect, createMemo, createResource, createSignal, lazy, on, onCleanup, onMount, untrack, type Component } from "solid-js";
// Loaded with this chunk, not with the app (first, to keep their place in the cascade).
import "../styles/settings.css";
import "../styles/setup.css";
import { api, call, findModel, state } from "../lib/store";
import type { BrowserInfo } from "../proto/BrowserInfo";
import { paneSettings } from "../lib/actions";
import { paneAction } from "../lib/bus";
import { thinkingOptions } from "../lib/thinking";
import { workspace } from "../lib/workspace";
import { botEditor, openSettings, setBotEditor, setSettingsAtList, setSettingsTab, setSettingsTarget, settingsAtList, settingsTab, settingsTarget, type SettingsTab, type SettingsTarget } from "../lib/ui";
import { leaveForm } from "../lib/unsaved";
import { remembered, rememberedNow } from "../lib/remembered";
import { nameRank } from "../lib/search";
import { onDemand } from "../lib/onDemand";
import { PartError } from "./PartError";
import { isTauri, touchUi } from "../lib/util";
import { updateNews } from "../lib/updateState";
import { updateWords } from "../lib/updates";
import { Icon, type IconName } from "./icons";
import { isAndroidApp, isDesktopApp, notificationsGet } from "../lib/native";
import { Modal, useBackToClose } from "./primitives";
import { NotConnected, PageContent, pageStillComing } from "./settings/kit";
import type { SettingEntry } from "./settings/searchIndex";

interface SectionDef {
  id: SettingsTab;
  label: string;
  icon: IconName;
  /** One short line under the name in the phone's list. */
  hint: string;
  /** More words the search finds it by. */
  keys?: string;
  /** A page inside a section (Passwords & keys in Privacy & safety…): its section. */
  parent?: SettingsTab;
  /** Not in Settings (its home is elsewhere): only the search shows it, and a tap goes there. */
  elsewhere?: boolean;
}

/**
 * Nine sections, each setting in exactly one of them; a few have a page of
 * their own one step deeper; Updates and Help & tour sit at the foot of the list.
 */
const SECTIONS: SectionDef[] = [
  { id: "appearance", label: "Appearance", icon: "palette", hint: "Theme, text size, colour", keys: "dark light theme colour color accent text size letters spacing density compact tiles space gap grout dim focus follows mouse files open window suggestions look" },
  { id: "notifications", label: "Notifications", icon: "bell", hint: "What you hear about", keys: "alerts quiet at night hours do not disturb mute muted battery push sound previews messages from agents reminders test" },
  { id: "models", label: "Models", icon: "cube", hint: "The AI models you use", keys: "ai provider service api key openai chatgpt anthropic claude code subscription account accounts local llama ollama default model roles titles summaries memory thinking small simpler instructions" },
  { id: "usage", label: "Usage", icon: "gauge", hint: "Limits, tokens and cost", keys: "usage cost spend price money budget tokens limit limits subscription plan accounts" },
  { id: "safety", label: "Privacy & safety", icon: "shieldCheck", hint: "Freedom, passwords, sandbox", keys: "security protect sandbox permission freedom yolo ask read only default passwords keys secrets bots help hand off encryption redact whiteboards pictures folders terminal" },
  { id: "memory", label: "Memory & skills", icon: "bookmark", hint: "What Tessera remembers", keys: "remember remembers profile personal work notes learned forget skills recipes procedures how to" },
  { id: "web", label: "Web & voice", icon: "globe", hint: "Web search, browser, voice", keys: "search searxng duckduckgo brave tavily browser web view internet voice speech microphone dictation dictate whisper transcribe" },
  { id: "devices", label: "Devices", icon: "phone", hint: "Phones, computers, browsers", keys: "pair pairing phone computers browsers machines node this computer desktop control rename name sign out laptop activity log what agents did" },
  { id: "connection", label: "Connection", icon: "server", hint: "Your server, at home and away", keys: "server remote access away tunnel cloudflare lan home network address web browsers disconnect" },
];
const PAGES: SectionDef[] = [
  { id: "secrets", parent: "safety", label: "Passwords & keys", icon: "key", hint: "Logins your agents can use", keys: "secrets credentials tokens api keys login logins machines titles saving typed" },
  { id: "commands", parent: "safety", label: "What commands can reach", icon: "terminal", hint: "Sandbox, folders, terminal", keys: "sandbox folders read write terminal shell console command line" },
  { id: "activity", parent: "devices", label: "Activity", icon: "listChecks", hint: "What agents did on your other computers", keys: "log logs history audit commands ran recent machine node" },
];
const UPDATES: SectionDef = { id: "updates", label: "Updates", icon: "refresh", hint: "Your version, and what is new", keys: "update upgrade version new release releases github install about changes changelog" };
const HELP: SectionDef = { id: "help", label: "Help & tour", icon: "info", hint: "Tour and guides", keys: "tour hints tips keyboard shortcuts guides about how do i" };
const FOOT: SectionDef[] = [UPDATES, HELP];
const ALL: SectionDef[] = [...SECTIONS, ...PAGES, ...FOOT];
/** Things that were in Settings once and live in the sidebar now: the search still finds them (App.tsx takes a tap there). */
const ELSEWHERE: SectionDef[] = [
  { id: "bots", label: "Bots", icon: "bot", hint: "In the sidebar", keys: "assistants templates persona", elsewhere: true },
  { id: "jobs", label: "Scheduled tasks", icon: "clock", hint: "In the sidebar", keys: "jobs schedule recurring every day duties pause task run once task limit last day task time zone run as bot task permission when task asks", elsewhere: true },
  { id: "archived", label: "Archived chats", icon: "archive", hint: "In the sidebar", keys: "archive restore", elsewhere: true },
];

/** Older names, and where each lives now (with the card to show, when it is one card of a section). */
const ALIASES: Partial<Record<SettingsTab, { to: SettingsTab; card?: string }>> = {
  general: { to: "appearance" },
  providers: { to: "models" },
  voice: { to: "web", card: "set-voice" },
  search: { to: "web" },
  skills: { to: "memory", card: "set-skills" },
  security: { to: "safety" },
  terminal: { to: "commands", card: "set-terminal" },
  machines: { to: "devices" },
  thiscomputer: { to: "devices" },
  servers: { to: "connection" },
};

// Each section loads the first time it is opened.
const AppearanceTab = lazy(() => import("./settings/AppearanceTab").then((m) => ({ default: m.AppearanceTab })));
const NotificationsTab = lazy(() => import("./settings/NotificationsTab").then((m) => ({ default: m.NotificationsTab })));
const ModelsTab = lazy(() => import("./settings/ModelsTab").then((m) => ({ default: m.ModelsTab })));
const UsageTab = lazy(() => import("./UsageTab").then((m) => ({ default: m.UsageTab })));
const SafetyTab = lazy(() => import("./settings/SafetyTab").then((m) => ({ default: m.SafetyTab })));
const SecretsTab = lazy(() => import("./Secrets").then((m) => ({ default: m.SecretsTab })));
const CommandsTab = lazy(() => import("./settings/CommandsTab").then((m) => ({ default: m.CommandsTab })));
const MemoryTab = lazy(() => import("./settings/MemoryTab").then((m) => ({ default: m.MemoryTab })));
const WebTab = lazy(() => import("./settings/WebTab").then((m) => ({ default: m.WebTab })));
const DevicesTab = lazy(() => import("./settings/DevicesTab").then((m) => ({ default: m.DevicesTab })));
const ActivityTab = lazy(() => import("./settings/ActivityTab").then((m) => ({ default: m.ActivityTab })));
const ServersTab = lazy(() => import("./settings/ConnectionTab").then((m) => ({ default: m.ServersTab })));
const searchIndex = onDemand(() => import("./settings/searchIndex"));
const UpdatesTab = lazy(() => import("./settings/UpdatesTab").then((m) => ({ default: m.UpdatesTab })));
const HelpTab = lazy(() => import("./settings/HelpTab").then((m) => ({ default: m.HelpTab })));

const VIEWS: readonly [SettingsTab, Component][] = [
  ["appearance", AppearanceTab], ["notifications", NotificationsTab], ["models", ModelsTab], ["usage", UsageTab], ["safety", SafetyTab],
  ["secrets", SecretsTab], ["commands", CommandsTab], ["memory", MemoryTab], ["web", WebTab],
  ["devices", () => <DevicesTab focus={settingsTab() === "thiscomputer" && isDesktopApp ? "this" : undefined} />],
  ["activity", ActivityTab], ["connection", ServersTab], ["updates", UpdatesTab], ["help", HelpTab],
];
/** These have something to show without a server. */
const LOCAL: readonly SettingsTab[] = ["appearance", "connection", "help", "notifications", "updates"];

/** The native notification settings exist (the Tessera app); `undefined` while checking. */
const [notifSupport, setNotifSupport] = createSignal<boolean | undefined>(undefined);
const tabShown = (t: SectionDef) => t.id !== "notifications" || notifSupport() === true || !isTauri;
/** Where a name (an older one too) lives now. */
const homeOf = (t: SettingsTab): SettingsTab => ALIASES[t]?.to ?? t;
const defOf = (t: SettingsTab) => ALL.find((s) => s.id === homeOf(t)) ?? SECTIONS[0];
/** The pages a search elsewhere finds (Found.tsx). */
export const findPages = (q: string) => ALL.filter((t) => nameRank(`${t.label} ${t.hint} ${t.keys ?? ""}`, q) > 1);

/** Phones (also a folded one): the list of sections, then one section at a time. */
const PHONE = "(max-width: 639px)";
/** Where the phone's list was scrolled, kept while the app runs. */
let listScroll = 0;
/** The section looked at last (the phone's list marks it), kept while the app runs. */
const [lastSeen, setLastSeen] = createSignal<SettingsTab | null>(null);

function useMedia(query: string) {
  const mq = matchMedia(query);
  const [on, setOn] = createSignal(mq.matches);
  const change = () => setOn(mq.matches);
  mq.addEventListener("change", change);
  onCleanup(() => mq.removeEventListener("change", change));
  return on;
}

/** Every word of the search is somewhere in the section's name, line or keywords. */
function sectionMatches(t: SectionDef, q: string): boolean {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = `${t.label} ${t.hint} ${t.keys ?? ""}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}

/**
 * Settings. Wide screens (an unfolded phone, computers): the sections down the
 * side, the open one beside them. Phones: like a phone's own settings, a list
 * of sections (icon, name, one line), and a tap opens one full screen with a
 * back arrow; the back gesture goes back a level (a page to its section, a
 * section to the list), then out.
 */
export function SettingsModal() {
  const tab = () => homeOf(settingsTab()!);
  const def = () => defOf(tab());
  /** The section in the side list (a page's own section). */
  const section = () => def().parent ?? def().id;
  const parentDef = () => (def().parent ? defOf(def().parent!) : null);
  if (notifSupport() === undefined)
    notificationsGet()
      .then((p) => setNotifSupport(!!p))
      .catch(() => setNotifSupport(false));
  const phone = useMedia(PHONE);
  const [view, setView] = createSignal<"list" | "section">(untrack(settingsAtList) ? "list" : "section");
  /** Which way the last move went (the phone slides pages in from that side). */
  const [moved, setMoved] = createSignal<"in" | "out" | null>(null);
  /** The open section came from the list (back returns there rather than out of Settings). */
  let fromList = false;
  const [query, setQuery] = createSignal("");
  const matching = createMemo(() => searchIndex.get()?.findRows(query()).filter((r) => tabShown(defOf(r.target.tab))) ?? []);
  // Probe only for matching rows. Keep only the available IDs, never a previous server's answer.
  const connected = () => state.ready && state.conn.state === "connected";
  function probe(ids: string[], available: () => Promise<string[]>) {
    const [supported] = createResource(
      () => connected() && matching().some(r => ids.includes(r.target.id)) && (state.conn.serverId ?? state.conn.endpoint ?? true),
      () => available().catch(() => []),
    );
    return { ids, supported };
  }
  const probes = [
    probe(["notification-digest"], async () => await call({ method: "get_notification_policy" }) ? ["notification-digest"] : []),
    probe(["home-network"], async () => (await api.setupStatus()).bind ? ["home-network"] : []),
    probe(["browser-access"], async () => (await api.remoteStatus()).web ? ["browser-access"] : []),
    probe(["server-web-browser", "browser-private-sites", "browser-window", "browser-picture"], async () => {
      const b = await call<BrowserInfo>({ method: "get_browser" });
      const ids = ["server-web-browser", "browser-private-sites"];
      if (b.enabled !== false && b.found) {
        ids.push("browser-window");
        if (b.headless && b.quality) ids.push("browser-picture");
      }
      return ids;
    }),
    probe(["voice-language", "voice-recordings", "set-voice-preparation"], async () => {
      const v = await api.getVoice();
      const ids = v.engine ? ["voice-recordings"] : [];
      if (v.engine && v.server) ids.push("set-voice-preparation");
      if (v.engine ? v.engine !== "off" : v.enabled) ids.push("voice-language");
      return ids;
    }),
  ];
  const here = ({ target: { id, tab } }: SettingEntry) => {
    if (id === "set-phone-assistant" && !isAndroidApp) return false;
    // One tile at a time has no space between tiles; a finger has no mouse and no keyboard to follow.
    if (id.startsWith("look-tile-") && workspace.mode() === "mobile") return false;
    if ((id === "look-tile-mouse" || id === "keyboard-shortcuts") && touchUi()) return false;
    if (id === "look-files" && !isTauri && touchUi()) return false;
    if (["connection", "web", "skills", "memory"].includes(tab) && !connected()) return false;
    const probe = probes.find(p => p.ids.includes(id));
    return !probe || (connected() && !probe.supported.loading && probe.supported()?.includes(id));
  };
  const rows = createMemo(() => matching().filter(here));
  /** What Tessera doesn't have, said in one line, with the settings that come closest. */
  const missing = createMemo(() => {
    const hit = searchIndex.get()?.missingFor(query(), rows());
    return hit && { text: hit.text, near: hit.near.filter((r) => here(r) && tabShown(defOf(r.target.tab))) };
  });
  // What assistants remember is found by its words, and leads to its entry.
  const [memory, { mutate: setMemory }] = createResource(() => query().trim().length > 1 && connected() && (state.conn.serverId ?? true), () => api.getMemory().catch(() => null));
  createEffect(on(rememberedNow, (now) => now && setMemory(now), { defer: true }));
  const kept = createMemo(() => (query().trim().length > 1 ? remembered(memory.latest).filter((entry) => nameRank(entry.text, query())) : []));
  /** The rows of the list: what is called that, else what comes closest to it. */
  const found = createMemo(() => (rows().length ? rows() : missing()?.near ?? []));
  createEffect(() => {
    if (query().trim()) void searchIndex.load();
  });
  const shown = createMemo(() => [...ALL, ...ELSEWHERE].filter((t) => tabShown(t) && sectionMatches(t, query())));
  /** What was half typed on a page waits there while Settings is open: such a page stays, out of sight. */
  const [drafts, setDrafts] = createSignal<readonly SettingsTab[]>([]);
  /** Where each section was scrolled while Settings is open. */
  const scrolls = new Map<SettingsTab, number>();
  let layout!: HTMLDivElement;
  let nav!: HTMLElement;
  let body!: HTMLDivElement;
  let search!: HTMLInputElement;
  let heading!: HTMLHeadingElement;
  const [route, setRoute] = createSignal<SettingsTarget | null>(null);
  const [unavailable, setUnavailable] = createSignal(false);
  type Origin = { tab: SettingsTab; view: "list" | "section"; fromList: boolean; query: string; nav: number; body: number; focus: HTMLElement | null; route: SettingsTarget | null };
  const origins: Origin[] = [];
  const botRoute = () => route()?.tab === "bots";
  const effortRoute = () => route()?.id === "chat-thinking-effort";
  const botAbove = () => !!botEditor()?.target && botRoute();
  const [modelMenuAbove, setModelMenuAbove] = createSignal(false);
  const chatWithEffort = () => {
    const id = workspace.focused();
    const content = id && workspace.panes[id]?.content;
    if (!id || !content || content.type !== "chat") return null;
    const kind = content.sessionId ? state.sessions[content.sessionId]?.info.kind : undefined;
    return kind !== "channel" && thinkingOptions(findModel(paneSettings(id).model)).length ? id : null;
  };
  const openChatEffort = () => {
    const pane = chatWithEffort();
    const opened = !!pane && paneAction(pane, "thinking", () => {
      setModelMenuAbove(false);
      if (effortRoute()) restoreOrigin();
    });
    if (opened) setModelMenuAbove(true);
    return opened;
  };

  // Content can arrive after navigation. Retry only when it changes, never after
  // another navigation or user input (including Tab from the header or search).
  function position(el: HTMLElement, move: () => boolean, unavailable?: () => void) {
    const events = ["wheel", "touchstart", "pointerdown", "keydown"];
    let expected = el.scrollTop;
    const scrolled = () => { if (Math.abs(el.scrollTop - expected) > 2) stop(); };
    const update = () => {
      if (move()) stop();
      else expected = el.scrollTop;
    };
    const observer = new MutationObserver(update);
    observer.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "open"] });
    const frame = requestAnimationFrame(update);
    // What a page lacks isn't known while it still waits for an answer (a slow line, a weak computer).
    let timeout = window.setTimeout(function over(waited = 0) {
      if (unavailable && waited < 60 && untrack(pageStillComing)) return void (timeout = window.setTimeout(over, 500, waited + 1));
      stop();
      unavailable?.();
    }, 3500);
    function stop() {
      cancelAnimationFrame(frame);
      clearTimeout(timeout);
      observer.disconnect();
      el.removeEventListener("scroll", scrolled);
      for (const ev of events) layout.removeEventListener(ev, stop, true);
    }
    el.addEventListener("scroll", scrolled);
    for (const ev of events) layout.addEventListener(ev, stop, { capture: true, passive: true });
    onCleanup(stop);
  }
  const restoreScroll = (el: HTMLElement, top: number) => position(el, () => {
    el.scrollTop = top;
    return Math.abs(el.scrollTop - top) <= 2;
  });
  let returning: Origin | undefined;
  function restoreOrigin() {
    const old = origins.pop();
    setSettingsTarget(null);
    setUnavailable(false);
    if (!old) return close();
    returning = old;
    batch(() => {
      setRoute(old.route);
      setQuery(old.query);
      fromList = old.fromList;
      setSettingsTab(old.tab);
      setMoved("out");
      setView(old.view);
    });
  }

  let pickerFocus: HTMLButtonElement | undefined;
  const pickBot = (id: string, button?: HTMLButtonElement) => {
    if (!state.ready || !state.bots.some((b) => b.id === id)) return;
    pickerFocus = button;
    setBotEditor({ id, target: route()!.id });
  };
  let singleBot = false;
  createEffect(on(botEditor, (bot, prev) => {
    if (bot || !prev?.target || !botRoute()) return;
    if (singleBot) {
      singleBot = false;
      restoreOrigin();
    } else {
      requestAnimationFrame(() => (pickerFocus?.isConnected ? pickerFocus : heading).focus({ preventScroll: true }));
    }
  }));
  createEffect(on(settingsTarget, (target) => {
    if (!target) return;
    if (target.fromSettings) origins.push({ tab: settingsTab()!, view: view(), fromList, query: query(),
      nav: nav.scrollTop, body: body.scrollTop, focus: document.activeElement as HTMLElement | null, route: route() });
    setRoute(target);
    setUnavailable(false);
    setMoved("in");
    setView("section");
    if (target.tab === "bots") {
      if (state.ready && state.bots.length === 1) {
        singleBot = true;
        pickBot(state.bots[0].id);
      } else requestAnimationFrame(() => heading.focus({ preventScroll: true }));
    } else {
      setSettingsTab(target.tab);
      // In the chat behind Settings when its model has one; without such a chat a page says where to look.
      if (target.id === "chat-thinking-effort" && !openChatEffort()) requestAnimationFrame(() => heading.focus({ preventScroll: true }));
    }
  }));
  onCleanup(() => setSettingsTarget(null));

  const openSection = (id: SettingsTab) => {
    origins.length = 0;
    setRoute(null);
    setSettingsTarget(null);
    setUnavailable(false);
    if (view() === "list") {
      listScroll = nav.scrollTop;
      fromList = true;
      setMoved("in");
    }
    setView("section");
    setSettingsTab(id);
  };
  const goList = () => {
    setMoved("out");
    setView("list");
    fromList = false;
  };
  const close = () => leaveForm(() => setSettingsTab(null));
  /** Up a level: a page to its section; a phone's section to the list it came from. */
  const upLevel = (): boolean => {
    if (route()) {
      restoreOrigin();
      return !!settingsTab();
    }
    if (def().parent) {
      setSettingsTab(def().parent!);
      return true;
    }
    if (phone() && view() === "section" && fromList) {
      goList();
      return true;
    }
    return false;
  };
  /** Back (gesture, Escape, the arrow): up a level, else Settings closes. */
  const back = () => {
    if (!upLevel()) close();
  };

  // Opened again at no particular section: the list. The request stays up until this change is
  // through, so the section openSettings() also sets (Appearance) doesn't open over the list.
  createEffect(() => {
    if (!settingsAtList()) return;
    untrack(() => {
      origins.length = 0;
      setRoute(null);
      setUnavailable(false);
      if (view() !== "list") goList();
    });
    queueMicrotask(() => setSettingsAtList(false));
  });
  // One destination per navigation. Back restores the exact origin instead of
  // racing a fresh section restore or replaying the link that led there.
  createEffect(on([settingsTab, route, view], ([t, target, where], prev) => {
    if (!t) return;
    if (returning) {
      const old = returning;
      returning = undefined;
      restoreScroll(nav, old.nav);
      if (!phone() || where === "section") restoreScroll(body, old.body);
      const frame = requestAnimationFrame(() => {
        const last = old.focus?.isConnected ? old.focus : old.query ? search : heading;
        last?.focus({ preventScroll: true });
      });
      onCleanup(() => cancelAnimationFrame(frame));
      return;
    }
    // A section opened from elsewhere while the list shows (a link in a dialog above).
    if (where === "list" && prev && prev[0] !== t && !settingsAtList()) {
      fromList = true;
      setView("section");
      return;
    }
    if (phone() && where === "list") {
      if (prev) restoreScroll(nav, listScroll);
      return;
    }
    if (target && (target.tab === "bots" || effortRoute() || homeOf(target.tab) !== homeOf(t))) return;
    const id = target?.id ?? ALIASES[t]?.card;
    if (!id) {
      if (prev && (prev[0] !== t || prev[2] !== where)) restoreScroll(body, scrolls.get(homeOf(t)) ?? 0);
      return;
    }
    position(body, () => {
      const row = document.getElementById(id);
      if (!row || !body.contains(row) || !row.getClientRects().length) return false;
      // Only this section moves, not the phone's sliding panes.
      const off = row.getBoundingClientRect().top - body.getBoundingClientRect().top - 8;
      if (Math.abs(off) > 2) body.scrollTop += off;
      if (!target) return false; // An older card link follows late-loading cards above it.
      row.focus({ preventScroll: true });
      return true;
    }, () => {
      if (!target) return;
      setUnavailable(true);
      heading.focus({ preventScroll: true });
    });
  }));

  createEffect(() => {
    if (!phone() || view() === "section") setLastSeen(section());
  });

  // The back gesture goes a level up; the last one leaves Settings.
  onMount(() => onCleanup(useBackToClose(() => upLevel() || close())));

  /** ↑/↓ move through the sections in the side list. */
  const onNavKey = (e: KeyboardEvent) => {
    if (phone() || query().trim() || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    if ((e.target as HTMLElement).closest("input")) return;
    const list = [...SECTIONS.filter(tabShown), ...FOOT];
    const i = list.findIndex((t) => t.id === section() || t.id === tab());
    const next = list[(i + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length];
    if (!next) return;
    e.preventDefault();
    openSection(next.id);
    requestAnimationFrame(() => nav.querySelector<HTMLElement>(".settings-tab.active")?.focus());
  };
  const onSearchKey = (e: KeyboardEvent) => {
    if (e.key === "Enter") {
      const row = found()[0] ?? kept()[0];
      if (row) {
        e.preventDefault();
        openSettings(row.target);
        return;
      }
      const first = query().trim() ? shown()[0] : undefined;
      if (first) {
        e.preventDefault();
        openSection(first.id);
      }
    } else if (e.key === "Escape" && query()) {
      // Clears the search; a second Escape closes Settings.
      e.preventDefault();
      e.stopPropagation();
      setQuery("");
    }
  };

  /** A keyboard starts in the search; a touch screen gets no keyboard popping up, just the page. */
  const firstFocus = () => (!touchUi() ? ".settings-search input" : phone() && view() === "list" ? ".settings-nav-head h2" : ".settings-head h3");

  const tabButton = (t: SectionDef) => (
    <button
      type="button"
      role={phone() || query().trim() || t.elsewhere ? undefined : "tab"}
      class="settings-tab"
      classList={{ elsewhere: !!t.elsewhere, active: phone() && view() === "list" ? lastSeen() === t.id : section() === t.id || tab() === t.id, page: !!t.parent }}
      aria-selected={phone() || query().trim() || t.elsewhere ? undefined : section() === t.id || tab() === t.id}
      data-tab={t.id}
      onClick={() => openSection(t.id)}
    >
      {/* (Beside the words there is no room for the mark in the narrow list.) */}
      <span class="settings-tab-icon" classList={{ "has-news": t.id === "updates" && !phone() && updateNews() }}>
        <Icon name={t.icon} size={phone() ? 18 : 16} />
      </span>
      <span class="settings-tab-text">
        <span class="settings-tab-label">{t.label}</span>
        <Show when={phone() || t.parent || t.elsewhere}>
          <span class="settings-tab-hint">{t.parent ? `In ${defOf(t.parent).label}` : t.id === "updates" && updateWords() || t.hint}</span>
        </Show>
        {/* The one section that has something to say from outside: how it stands. */}
        <Show when={t.id === "updates" && !phone() && !query().trim() && updateWords()}>{(words) => <span class="settings-tab-note">{words().replace(", up to date", "")}</span>}</Show>
      </span>
      <Show when={t.id === "updates" && phone() && updateNews()}><span class="tab-dot" role="img" aria-label="New" /></Show>
      <Show when={t.id === "web" && state.server && !state.server.voice_engine && !state.server.voice}>
        <span class="tab-dot" role="img" aria-label="Voice typing isn't set up" data-tip="Voice typing isn't set up" />
      </Show>
      <Show when={phone()}>
        <Icon name="chevronRight" size={16} class="settings-tab-chev" />
      </Show>
    </button>
  );

  return (
    <Modal onClose={back} title="Settings" size="lg" class={modelMenuAbove() ? "settings settings-behind-chat" : "settings"} hideHeader ownBack initialFocus={firstFocus()}>
      <div ref={layout} class="settings-layout" data-view={phone() ? view() : undefined} data-moved={phone() ? (moved() ?? undefined) : undefined} inert={botAbove()}>
        <aside class="settings-nav" aria-label="Settings sections" ref={nav}>
          <div class="settings-nav-head">
            <h2 tabIndex={-1}>Settings</h2>
            <Show when={phone()}>
              <button type="button" class="icon-btn settings-x" aria-label="Close settings" onClick={close}>
                <Icon name="x" />
              </button>
            </Show>
          </div>
          <label class="settings-search">
            <Icon name="search" size={phone() ? 17 : 14} />
            <input
              ref={search}
              type="search"
              placeholder="Search settings"
              aria-label="Search settings"
              autocomplete="off"
              spellcheck={false}
              value={query()}
              onInput={(e) => setQuery(e.currentTarget.value)}
              on:keydown={onSearchKey}
            />
          </label>
          <div class="settings-tabs" classList={{ "settings-query": !!query().trim() }} role={phone() || query().trim() ? undefined : "tablist"}
            aria-orientation={phone() || query().trim() ? undefined : "vertical"} onKeyDown={onNavKey}>
            <Show when={!query().trim()} fallback={<>
              <Show when={missing()}>{(m) => <p class="settings-none" role="status">{m().text}</p>}</Show>
              <Show when={found().length}>
                <div class="settings-group-rows">
                  <For each={found()}>{(r) => (
                    <button type="button" class="settings-tab settings-intent" data-setting-result={r.target.id} onClick={() => openSettings(r.target)}>
                      <span class="settings-tab-label">{r.label}</span>
                      <span class="setting-help">{r.help}</span>
                      <span class="small muted">{r.home}</span>
                    </button>
                  )}</For>
                </div>
              </Show>
              <Show when={kept().length}>
                <p class="settings-query-heading">Remembered</p>
                <div class="settings-group-rows">
                  <For each={kept()}>{(r) => (
                    <button type="button" class="settings-tab settings-intent" data-setting-result={r.target.id} onClick={() => openSettings(r.target)}>
                      <span class="settings-tab-label settings-kept">{r.text}</span>
                      <span class="small muted">{r.home}</span>
                    </button>
                  )}</For>
                </div>
              </Show>
              <Show when={shown().length}>
                <p class="settings-query-heading">Sections</p>
                <div class="settings-group-rows"><For each={shown()}>{tabButton}</For></div>
              </Show>
              <Show when={!found().length && !kept().length && !shown().length && !missing()}>
                <Show when={!probes.some(p => p.supported.loading) && !memory.loading && searchIndex.get()} fallback={<div class="settings-none" role="status">
                  <Show when={searchIndex.error()} fallback="Looking for settings…"><PartError error={searchIndex.error()} retry={searchIndex.retry} /></Show>
                </div>}>
                  {/* Never "nothing" above something: what comes close stands under its own words. */}
                  {(index) => <Show when={index().closestSection(query(), SECTIONS.filter(tabShown))} fallback={<p class="settings-none" role="status">Nothing found for “{query().trim()}”.</p>}>
                    {(closest) => <>
                      <p class="settings-query-heading" role="status">Close to “{query().trim()}”</p>
                      <div class="settings-group-rows">{tabButton(closest())}</div>
                    </>}
                  </Show>}
                </Show>
              </Show>
            </>}>
              <div class="settings-group-rows">
                <For each={SECTIONS.filter(tabShown)}>{tabButton}</For>
              </div>
              <div class="settings-group-rows settings-foot"><For each={FOOT}>{tabButton}</For></div>
            </Show>
          </div>
        </aside>
        <section class="settings-main" role={phone() ? undefined : "tabpanel"} aria-label={botRoute() ? "Choose a bot" : effortRoute() ? "Thinking effort" : def().label}>
          <header class="settings-head">
            <Show when={route() || parentDef() || phone()}>
              <button
                type="button"
                class="icon-btn settings-back"
                aria-label={route() ? "Back" : parentDef() ? `Back to ${parentDef()!.label}` : "All settings"}
                data-tip={!route() && parentDef() ? parentDef()!.label : undefined}
                onClick={() => route() ? back() : parentDef() ? setSettingsTab(parentDef()!.id) : goList()}
              >
                <Icon name="chevronLeft" size={20} />
              </button>
            </Show>
            <div class="grow">
              <Show when={parentDef() && !botRoute() && !effortRoute()}>
                <div class="settings-crumb">{parentDef()!.label}</div>
              </Show>
              <h3 ref={heading} tabIndex={-1}>{botRoute() ? "Choose a bot" : effortRoute() ? "Thinking effort" : def().label}</h3>
            </div>
            <button type="button" class="icon-btn" aria-label="Close settings" data-tip="Close" data-kbd="Esc" onClick={close}>
              <Icon name="x" />
            </button>
          </header>
          <div class="settings-body" ref={body} onScroll={() => { if (!botRoute() && !effortRoute()) scrolls.set(tab(), body.scrollTop); }}>
            <Show when={unavailable()}><p class="settings-none" role="status">This setting isn't available here right now.</p></Show>
            <Show when={botRoute()}>
              <div class="settings-target-panel">
                <Show when={state.ready} fallback={<NotConnected />}>
                  <Show when={state.bots.length} fallback={<p>No bots yet. Create one from Bots in the sidebar before choosing which chats it can read.</p>}>
                    <p>Chat access is set separately for each bot.</p>
                    <div class="settings-group-rows"><For each={state.bots}>{(bot) => (
                      <button type="button" class="settings-tab settings-intent" onClick={(e) => pickBot(bot.id, e.currentTarget)}>{bot.name} · @{bot.handle}</button>
                    )}</For></div>
                  </Show>
                </Show>
              </div>
            </Show>
            <Show when={effortRoute()}>
              <div class="settings-target-panel">
                <p>It is chosen in a chat, beside the model. New chats on that model begin with it.</p>
                <button type="button" class="btn" onClick={() => openSettings({ tab: "models", id: "remembered-thinking" })}>Levels new chats begin with</button>
              </div>
            </Show>
            <Show when={!state.ready && !LOCAL.includes(tab()) && !botRoute() && !effortRoute()}><NotConnected /></Show>
            <For each={VIEWS}>{([id, View]) => {
              const here = () => tab() === id && !botRoute() && !effortRoute();
              return (
                <Show when={(here() || drafts().includes(id)) && (state.ready || LOCAL.includes(id))}>
                  <div class="settings-page" hidden={!here()} onInput={() => drafts().includes(id) || setDrafts([...drafts(), id])}>
                    <PageContent><View /></PageContent>
                  </div>
                </Show>
              );
            }}</For>
          </div>
        </section>
      </div>
    </Modal>
  );
}
