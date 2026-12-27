// The menu of a chat's tile: the plain list a chat has everywhere (`chatMenuItems`), under what is set for it.
// What has more behind it opens in the menu's place, on a page with a way back.
import { For, Match, Show, Suspense, Switch, createEffect, createMemo, createSignal, lazy, onCleanup, onMount, type JSX } from "solid-js";
import type { ModelInfo } from "../../proto/ModelInfo";
import type { AllowedHere } from "../../proto/AllowedHere";
import type { PermissionMode } from "../../proto/PermissionMode";
import type { SessionInfo } from "../../proto/SessionInfo";
import {
  PERMISSIONS,
  chatMenuItems,
  chooseCwd,
  compactSession,
  fastAvailable,
  paneSettings,
  replaceWithNewChat,
  requestClosePane,
  setPaneFast,
  setPanePermission,
  setPaneSubagents,
} from "../../lib/actions";
import { serverPermission } from "../../lib/freedom";
import { daybreakAvailable, daybreakOffer, setPaneDaybreak } from "../../lib/daybreak";
import { api, botById, call, isBotDm, isBusy, modelLabel, refreshProviders, state, upsertSession, type SessionState } from "../../lib/store";
import { openBotEditor, setOverviewOpen, toastError } from "../../lib/ui";
import { openBotProfile } from "../BotEditor";
import { describeSchedule, validSchedule } from "../../lib/schedule";
import { fmtCost, fmtTokens, plural, tildify, touchUi } from "../../lib/util";
import { isPrivatePane, toggleMaximize, workspace } from "../../lib/workspace";
import { Icon, type IconName } from "../icons";
import { fillsFromHeader } from "../FullScreenButton";
import { usePane } from "../PaneContext";
import { ALT } from "../TopBar";
import { Toggle, useBackToClose } from "../primitives";
import { paneAction } from "../../lib/bus";
import "../../styles/tile-options.css";

/** This chat's helper limits: loaded the first time the options show them. */
const ChatHelperLimits = lazy(() => import("./HelperLimits").then((m) => ({ default: m.ChatHelperLimits })));

type Page = "permission" | "room" | "settings";
const ALLOWED = "Allowed in this chat";
const TITLES: Record<Page, string> = { permission: "Permissions", room: "Room for this chat", settings: "Chat settings" };

export function TileOptions(props: {
  paneId: string;
  session: SessionState | undefined;
  onClose: () => void;
  onRename: () => void;
  focus?: "permission" | "context" | "fast" | "folder";
  /** The model, where the header has no room for it. */
  model?: { label: string; detail?: string; fast?: boolean; onChange: () => void };
}) {
  const settings = () => paneSettings(props.paneId);
  const info = () => props.session?.info;
  const channel = () => info()?.kind === "channel";
  const dm = () => isBotDm(info());
  const bot = () => (channel() ? undefined : botById(info()?.bot_id ?? draftBot()));
  const draftBot = () => {
    const c = workspace.panes[props.paneId]?.content;
    return c?.type === "chat" && !c.sessionId ? c.draft?.botId : undefined;
  };
  const pane = usePane();
  const isMax = () => workspace.maximized() === props.paneId;
  const ctx = () => info()?.context;
  const ctxPct = () => (ctx()?.window ? Math.min(100, Math.round((ctx()!.tokens / ctx()!.window) * 100)) : 0);
  /** Older parts get shortened soon: the only time there is something to say, and to do. */
  const tight = () => ctxPct() > 70;
  /** The model, while it could hold more of this chat than it is used for and half of that is
      used: before then there's nothing to make room for (Settings, Models has the choice). */
  const roomier = () => {
    const ref = info()?.model;
    const m = state.providers.find((p) => p.id === ref?.provider)?.models.find((x) => x.id === ref?.model);
    return m?.room && m.room.tokens < m.context_window && ctxPct() >= 50 ? m : undefined;
  };
  const useAll = (m: ModelInfo) =>
    void call<null>({ method: "set_model_room", params: { provider: m.provider, model: m.id, tokens: 0 } }).then(() => refreshProviders(), toastError);
  const act = (fn: () => void) => () => {
    props.onClose();
    fn();
  };
  /** The question before YOLO covers this menu and closes it: "Cancel" leads back here. */
  const choose = async (mode: PermissionMode) => {
    const pane = props.paneId;
    if (!(await setPanePermission(pane, mode, true))) paneAction(pane, "permission");
  };
  const priv = () => isPrivatePane(props.paneId);
  // Only a direct bot chat or its unsent draft should carry the bot forward.
  const freshBot = () => !priv() && (!info() || info()?.kind === "chat") ? bot() : undefined;
  const effective = () => serverPermission(settings().permission);
  const perm = () => PERMISSIONS.find((p) => p.value === effective()) ?? PERMISSIONS[0];
  const claudeFast = () => state.providers.some(p => p.id === settings().model?.provider && p.kind === "claude_code");
  /** Whether Claude Code uses what the chat's folder brings. null: nothing to decide, or an older server. */
  const [setup, setSetup] = createSignal<boolean | null>(null);
  const folderSetup = (used?: boolean) => call<boolean | null>({ method: "folder_setup", params: { session_id: info()!.id, used } }).then(setSetup);
  if (info() && claudeFast()) folderSetup().catch(() => {});
  const fast = () => !channel() && fastAvailable(props.paneId);
  /** A saved opt-in this model can't confirm offers only the way back. */
  const unconfirmed = () => !channel() && settings().daybreak && !daybreakAvailable(props.paneId);
  const offer = () => (channel() || unconfirmed() ? undefined : daybreakOffer(props.paneId));
  const offerNote = (o: NonNullable<ReturnType<typeof offer>>) =>
    o.here ? "OpenAI’s program for defensive security work. Access comes from OpenAI." : `Your account doesn’t offer it on ${modelLabel(settings().model)}. Turning it on switches this chat to ${o.target.name || o.target.id}.`;
  /** Its name: that is what one knows it by, and the end of a path is the first thing to be cut off. */
  const folder = () => {
    const at = settings().cwd && tildify(settings().cwd, state.server?.home);
    return at ? at.replace(/\/+$/, "").split("/").pop() || "/" : "Server default";
  };
  /** What was allowed for the rest of it, its helpers' own with it. */
  const allowed = createMemo(() => {
    const out: Allowed[] = [], add = (i: SessionInfo) => {
      for (const it of i.allowed ?? []) out.push({ ...it, chat: i.id, whose: it.bot_id ? `@${botById(it.bot_id)?.handle ?? "a bot that is gone"}` : i === info() ? undefined : `For the helper “${i.title}”` });
      for (const s of Object.values(state.sessions)) if (s.info.parent_id === i.id && s.info.kind === "subagent") add(s.info);
    };
    if (info()) add(info()!);
    return out;
  });
  /** Where no mode can be chosen, what was allowed is all there is to see. */
  const modes = () => !channel() && !priv();
  const title = (p: Page) => p === "permission" && !modes() ? ALLOWED : TITLES[p];
  const hasSettings = () => !dm() && (!priv() || !!bot() || fast() || unconfirmed() || !!offer());

  const first: Page | undefined = props.focus && ({ permission: "permission", context: "room", fast: "settings", folder: "settings" } as const)[props.focus];
  const [page, setPage] = createSignal<Page | undefined>(first);
  let dialog!: HTMLDivElement;
  /** Its rows change. A sheet keeps its height, so the rows stay under the thumb. */
  const go = (to?: Page) => {
    const from = page();
    dialog.style.minHeight = dialog.closest(".as-sheet") ? `${dialog.offsetHeight}px` : "";
    setPage(to);
    dialog.closest(".popover")!.scrollTop = 0;
    dialog.querySelector<HTMLElement>(to ? ".opt-back" : `[data-page="${from}"]`)?.focus({ preventScroll: true });
  };
  createEffect(() => { if (touchUi() && page() && page() !== first) onCleanup(useBackToClose(() => go())); });

  onMount(() => {
    // Opened by a tap or a click, the first control takes focus without a ring; the first key shows it.
    const from = document.activeElement;
    if (!from?.matches(":focus-visible") || from.matches("input, textarea, select, [contenteditable]")) {
      dialog.dataset.quiet = "";
      dialog.addEventListener("keydown", () => delete dialog.dataset.quiet, { once: true });
    }
    // A lazy arrival changes the sheet's height. Finish only its entrance so
    // the controls are hit where they are drawn as soon as they appear.
    for (const animation of dialog.closest(".popover")?.getAnimations() ?? []) {
      if (animation instanceof CSSAnimation && animation.animationName === "sheet-in") animation.finish();
    }
    const frame = requestAnimationFrame(() => {
      if (!dialog.isConnected) return;
      const section = dialog.querySelector<HTMLElement>("[data-focus]");
      const within = section ?? dialog;
      const target = within.querySelector<HTMLElement>("[aria-checked=true]") ?? within.querySelector<HTMLElement>("button:not(:disabled), input, select") ?? within;
      if (!target.matches("button, input, select")) target.tabIndex = -1;
      target.focus({ preventScroll: true });
      section?.scrollIntoView({ block: "nearest" });
    });
    onCleanup(() => cancelAnimationFrame(frame));
  });
  const onKey = (e: KeyboardEvent) => {
    const by = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (!by || (e.target as HTMLElement).matches("input")) return;
    e.preventDefault();
    const list = [...dialog.querySelectorAll<HTMLElement>("button:not(:disabled)")];
    list.at((list.indexOf(document.activeElement as HTMLElement) + by) % list.length)?.focus();
  };

  return (
    <div ref={dialog} class="menu tile-opts" role="dialog" aria-label="Chat options" onKeyDown={onKey}>
      <Show when={page()} fallback={
        <>
          <Show when={modes()} fallback={<Show when={allowed().length}><Row page="permission" icon="shieldCheck" label={ALLOWED} value={allowed().length} onClick={() => go("permission")} /></Show>}>
            <Row page="permission" icon={perm().icon} label="Permissions" value={perm().label} warn={perm().value === "auto"} onClick={() => go("permission")} />
          </Show>
          <Show when={props.model}>
            {(m) => (
              <Row class="opt-model" deeper icon="cpu" label="Model" onClick={act(m().onChange)} value={<>
                <Show when={m().fast}><Icon name="fast" size={12} class="fast-mark" aria-label="Fast mode" />{" "}</Show>
                {m().label}
                <Show when={m().detail}>{" · "}<span class="opt-model-think">{m().detail}</span></Show>
              </>} />
            )}
          </Show>
          <Show when={info() && !channel() && ctx()}>
            {(c) => (
              <div class="opt-room">
                <Row page="room" icon="gauge" label={c().preparing ? "Making room…" : tight() ? "Nearly full" : "How full this chat is"} value={c().window && !tight() && !c().preparing ? `${ctxPct()}%` : undefined}
                  note={tight() && !c().preparing ? "Older parts get shortened" : undefined} onClick={() => go("room")} />
                <Show when={tight()}>
                  <button type="button" class="opt-do" disabled={isBusy(info()) || c().preparing} onClick={act(() => void compactSession(info()!.id))}>Make room</button>
                </Show>
              </div>
            )}
          </Show>
          <Show when={hasSettings()}><Row page="settings" icon="sliders" label="Chat settings" onClick={() => go("settings")} /></Show>
          <Show when={!dm()}><Line /></Show>

          <Show when={info()?.task?.goal}><Row icon="flag" label="Goal" onClick={act(() => paneAction(props.paneId, "goal"))} /></Show>
          <Show when={info()}><Row icon="search" label="Find in chat" onClick={act(() => paneAction(props.paneId, "find"))} /></Show>
          <Show when={info() || bot()}>
            <Row icon="compose" label="New chat here"
              tip={freshBot() ? `Start a fresh chat with ${freshBot()!.name} in this tile` : "Replace this chat with a fresh one, in this tile"}
              onClick={act(() => void replaceWithNewChat(props.paneId, freshBot()?.id))} />
          </Show>
          {/* A phone shows one chat at a time: the others that are open stand here (or are a swipe away). */}
          <Show when={workspace.mode() === "mobile" && workspace.order().length > 1}>
            <Row icon="mosaic" label="Open chats" value={workspace.order().length} deeper onClick={act(() => setOverviewOpen(true))} />
          </Show>
          <Show when={workspace.mode() === "tile"}>
            <Show when={!fillsFromHeader(pane)}>
              <Row icon={isMax() ? "minimize" : "maximize"} label={isMax() ? "Restore" : "Full screen"} onClick={act(() => toggleMaximize(props.paneId))} kbd={`${ALT} F`} />
            </Show>
            <Show when={!priv()}><Row icon="x" label="Close" onClick={act(() => void requestClosePane(props.paneId))} kbd={`${ALT} W`} /></Show>
          </Show>
          <Show when={priv()}><Row icon="x" label="Close & delete" danger onClick={act(() => void requestClosePane(props.paneId))} kbd={`${ALT} W`} /></Show>
          <Show when={info() && !priv()}>
            <Line />
            <For each={chatMenuItems(info()!, props.onRename)}>
              {(it) => ("onSelect" in it ? <Row icon={it.icon!} label={it.label} danger={it.danger} onClick={act(it.onSelect)} /> : <Line />)}
            </For>
          </Show>
        </>
      }>
        {/* The way back stands where the first row was. */}
        <button type="button" class="menu-item opt-back" onClick={() => go()}>
          <span class="menu-icon"><Icon name="chevronLeft" size={16} /></span>
          <span class="menu-label">{title(page()!)}</span>
        </button>
        <Line />
        <Switch>
          <Match when={page() === "permission"}>
            <Show when={modes()}>
            <div class="perm-seg" role="radiogroup" aria-label="Permissions for this chat" data-focus={first === "permission" ? "" : undefined}>
              <For each={PERMISSIONS}>
                {(p) => (
                  <button type="button" role="radio" class="menu-item" classList={{ on: effective() === p.value, yolo: p.value === "auto" }} aria-checked={effective() === p.value} onClick={() => void choose(p.value)}>
                    <span class="menu-icon"><Icon name={p.icon} size={16} stroke={p.value === "auto" ? 2 : undefined} /></span>
                    <span class="menu-text"><span class="menu-label">{p.label}</span><span class="menu-desc">{p.short}</span></span>
                    <Show when={effective() === p.value}><Icon name="check" size={16} class="menu-check" /></Show>
                  </button>
                )}
              </For>
            </div>
            <Show when={effective() !== settings().permission || effective() === "auto"}>
              <p class="opt-hint">{effective() === "auto" ? "What would wipe the computer stays blocked." : "This server can’t protect commands fully, so it asks before each one."}</p>
            </Show>
            <Show when={setup() !== null && effective() !== "auto"}>
              <Line />
              <Choice icon="folder" label="This folder’s own setup" note="Hooks, servers and commands it brings for Claude Code" on={setup()!} set={(v) => void folderSetup(v).catch(toastError)} />
            </Show>
            </Show>
            <Show when={allowed().length}>
              <Show when={modes()}><div class="menu-heading">{ALLOWED}</div></Show>
              <For each={allowed().map(keyOf)}>{(k) => <AllowedRow key={k} all={allowed} />}</For>
            </Show>
          </Match>
          <Match when={page() === "room" && ctx()}>
            {(c) => (
              <>
                <dl class="opt-facts">
                  <dt>Left</dt>
                  <dd>{c().preparing ? "Making room…" : c().window ? `${c().source === "reported" ? "" : "About "}${100 - ctxPct()}% of ${fmtTokens(c().window)} tokens` : "Not known"}</dd>
                  <Show when={c().compactions}><dt>Shortened</dt><dd>{plural(c().compactions, "time", "times")}</dd></Show>
                  <Show when={fmtCost(info()!.usage?.cost_usd)}>{(cost) => <><dt>Cost so far, about</dt><dd class="opt-cost">{cost()}</dd></>}</Show>
                </dl>
                <Show when={roomier()}>
                  {(m) => <Row icon="plus" label={`Use all ${fmtTokens(m().context_window)}`} note="For every chat on this model" onClick={() => useAll(m())} />}
                </Show>
                <p class="opt-hint">When it is full, older parts get shortened by themselves. Nothing is deleted.</p>
              </>
            )}
          </Match>
          <Match when={page() === "settings"}>
            <Show when={fast()}>
              <Choice icon="fast" label="Fast mode" note={claudeFast() ? "Billed to Claude usage credits, outside your plan." : "Quicker replies may cost extra."} on={!!settings().fast} set={(v) => void setPaneFast(props.paneId, v)} focus={props.focus === "fast"} />
            </Show>
            <Show when={offer()}>
              {(o) => <Choice icon="shield" label="Daybreak Blue" note={offerNote(o())} on={!!settings().daybreak} set={(v) => void setPaneDaybreak(props.paneId, v)} />}
            </Show>
            <Show when={unconfirmed()}>
              <Row icon="shieldCheck" label="Use standard safeguards" note="OpenAI could not confirm this chat’s program access. This does not retry a stopped request." onClick={() => void setPaneDaybreak(props.paneId, false)} />
            </Show>
            <Show when={!priv()}>
              <Row icon="folder" label="Starting folder" value={folder()} tip={settings().cwd} deeper onClick={act(() => void chooseCwd(props.paneId).then((chosen) => { if (chosen) paneAction(props.paneId, "folder"); }))} />
              <Show when={!channel()}>
                <Choice icon="users" label="Helpers" note={settings().subagents ? "May start helpers" : "Works alone"} on={settings().subagents} set={(v) => void setPaneSubagents(props.paneId, v)} />
                <Show when={settings().subagents && info()?.kind !== "subagent" && info()}>
                  {(i) => <Suspense><ChatHelperLimits session={i()} /></Suspense>}
                </Show>
              </Show>
            </Show>
            <Show when={bot()}>
              {(b) => (
                <>
                  <Line />
                  <Row icon="user" label="Profile" onClick={act(() => openBotProfile(b().id))} />
                  <Row icon="bot" label={`Edit ${b().name}`} onClick={act(() => openBotEditor(b().id))} />
                </>
              )}
            </Show>
          </Match>
        </Switch>
      </Show>
    </div>
  );
}

/** One of `SessionInfo.allowed`: the chat it belongs to (this one, or a helper's), and whose it is where that isn't the chat. */
type Allowed = AllowedHere & { chat: string; whose?: string };
const keyOf = (a: Allowed) => `${a.chat} ${a.id}`;

/** What it covers in full opens under it; the X takes it back at once. */
function AllowedRow(props: { key: string; all: () => Allowed[] }) {
  // (By its key: the list comes anew with every change of the chat, and an open row stays open.)
  const it = createMemo<Allowed>((was) => props.all().find((a) => keyOf(a) === props.key) ?? was, props.all().find((a) => keyOf(a) === props.key)!);
  const [open, setOpen] = createSignal(false);
  const [going, setGoing] = createSignal(false);
  let row!: HTMLDivElement;
  const takeBack = async () => {
    if (going()) return;
    setGoing(true);
    // Its row goes, the menu keeps its height: one that opened upwards would bring another choice under the pointer.
    const menu = row.closest<HTMLElement>(".tile-opts")!;
    menu.style.minHeight = `${menu.offsetHeight}px`;
    const next = row.nextElementSibling?.querySelector<HTMLElement>(".icon-btn") ?? row.parentElement?.querySelector<HTMLElement>("[aria-checked=true], .opt-back");
    try {
      const had = row.contains(document.activeElement);
      upsertSession(await api.takeBack(it().chat, it().id));
      if (had) next?.focus({ preventScroll: true });
    } catch (e) {
      toastError(e, "Could not take it back");
    } finally {
      setGoing(false);
    }
  };
  return (
    <div ref={row} class="opt-allowed">
      <button type="button" class="menu-item" aria-expanded={open()} onClick={() => setOpen(!open())}>
        <span class="menu-text">
          <span class="menu-label">{upper(inWords(it().words))}</span>
          <Show when={it().whose}><span class="menu-desc">{it().whose}</span></Show>
          <Show when={open()}><span class="menu-desc">{`Covers ${it().covers || "requests like the one you allowed"}.`}</span></Show>
          <Show when={open() && it().asked && it().asked !== it().words}><span class="menu-desc">{`Allowed for: ${inWords(it().asked!)}`}</span></Show>
        </span>
      </button>
      <button type="button" class="icon-btn" aria-label={`Take back: ${inWords(it().words)}`} data-tip="Take back" disabled={going()} onClick={() => void takeBack()}>
        <Icon name="x" size={15} />
      </button>
    </div>
  );
}
const upper = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** A schedule by when it comes, as on its card: "Every day at 6:00 PM · Frost check" (the server has "0 18 * * * · …"). */
const inWords = (s: string) => s.replace(/^(.+?)(?= · )/, (at) => (validSchedule(at) ? describeSchedule(at) : at));

const Line = () => <div class="menu-sep" role="separator" />;

/** A row as every menu has it. `page`: one of the pages here opens from it. */
function Row(props: { icon: IconName; label: string; value?: JSX.Element; note?: string; kbd?: string; page?: Page; deeper?: boolean; danger?: boolean; warn?: boolean; tip?: string; class?: string; onClick: () => void }) {
  return (
    <button type="button" class={`menu-item act-btn ${props.class ?? ""}`} classList={{ danger: !!props.danger }} data-page={props.page} data-tip={props.tip} onClick={props.onClick}>
      <span class="menu-icon"><Icon name={props.icon} size={16} /></span>
      <span class="menu-text">
        <span class="menu-label">{props.label}</span>
        <Show when={props.note}><span class="menu-desc">{props.note}</span></Show>
      </span>
      <Show when={props.value !== undefined}><span class="opt-line-value" classList={{ warn: !!props.warn }}>{props.value}</span></Show>
      <Show when={props.kbd && !touchUi()}><kbd class="menu-hint">{props.kbd}</kbd></Show>
      <Show when={props.page || props.deeper}><Icon name="chevronRight" size={14} class="menu-go" /></Show>
    </button>
  );
}

/** A row that is on or off: a press anywhere on it changes it. */
function Choice(props: { icon: IconName; label: string; note: string; on: boolean; set: (on: boolean) => void; focus?: boolean }) {
  return (
    <label class="menu-item opt-line" data-focus={props.focus ? "" : undefined}>
      <span class="menu-icon"><Icon name={props.icon} size={16} /></span>
      <span class="menu-text"><span class="menu-label opt-line-label">{props.label}</span><span class="menu-desc">{props.note}</span></span>
      <Toggle checked={props.on} onChange={props.set} label={props.label} />
    </label>
  );
}
