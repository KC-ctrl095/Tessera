import { Match, Show, Switch, createSignal, onCleanup, onMount, type ComponentProps, type JSX } from "solid-js";
import { serverPermission } from "../../lib/freedom";
import { PERMISSIONS, YOLO_HELP, fastAvailable, paneSettings, patchPane, renameSession, requestClosePane, setChannelMembers, setPaneFast } from "../../lib/actions";
import { onPaneAction, type PaneAction } from "../../lib/bus";
import { windowState } from "../../lib/chatState";
import { botById, findModel, isBotDm, isBusy, isRoom, modelLabel, state, type SessionState } from "../../lib/store";
import { levelNow, thinkingOptions } from "../../lib/thinking";
import { openBotEditor, setDrawerOpen } from "../../lib/ui";
import { touchUi } from "../../lib/util";
import { isPrivatePane, workspace } from "../../lib/workspace";
import { AvatarStack, BotAvatar, dmLabel, botColor } from "../bots";
import { avatarGlyph } from "../../avatars/value";
import { Icon } from "../icons";
import { compactHead, terseHead, usePane } from "../PaneContext";
import { FullScreenButton } from "../FullScreenButton";
import { StateHere } from "../StateLine";
import { Menu, Popover, type MenuItem } from "../primitives";
import { ALT } from "../TopBar";
import { ModelMenu, offlineText, type ThinkingControl } from "./Pickers";
import { onDemand } from "../../lib/onDemand";
import { PartError } from "../PartError";
import { NewTileButton, newInHeader } from "../NewMenu";
import "../../styles/phone-controls.css";

const optionsPart = onDemand(() => import("./TileOptions"), "TileOptions");
function OptionsGate(props: ComponentProps<typeof import("./TileOptions").TileOptions>) {
  if (!optionsPart.get() && !optionsPart.error()) void optionsPart.load();
  let cancel: HTMLButtonElement | undefined;
  onMount(() => { if (!optionsPart.get()) cancel?.focus(); });
  return <Show when={optionsPart.get()} fallback={<div class="tile-opts tile-opts-loading" role="dialog" aria-label="Chat options" aria-busy={!optionsPart.error()}>
    <Show when={optionsPart.error()} fallback={<p role="status">Loading chat options…</p>}>
      <PartError error={optionsPart.error()} retry={optionsPart.retry} />
    </Show>
    <button ref={cancel} type="button" class="btn btn-ghost" onClick={props.onClose}>Cancel</button>
  </div>}>{m => { const View = m().TileOptions; return <View {...props} />; }}</Show>;
}

type PopKind = "model" | "options" | "members";
/** The tile a control belongs to: its menus stay inside it. */
const ownTile = (el: HTMLElement) => el.closest<HTMLElement>(".pane");

type Pop = { kind: PopKind; anchor: HTMLElement; focus?: "thinking" | "permission" | "context" | "fast" | "folder"; afterClose?: () => void } | null;


/**
 * Calm tile header: identity and title, a compact model chip, and one
 * options button for everything else. A YOLO badge (a struck-through shield) shows when YOLO applies.
 */
export function ChatHeader(props: { session: SessionState | undefined }) {
  const pane = usePane();
  const [pop, setPop] = createSignal<Pop>(null);
  const closePop = () => {
    const done = pop()?.afterClose;
    setPop(null);
    done?.();
  };
  onCleanup(() => pop()?.afterClose?.());
  const [editing, setEditing] = createSignal(false);
  const settings = () => paneSettings(pane.paneId);
  const info = () => props.session?.info;
  const model = () => findModel(settings().model);
  /** The chat's model is on a server of the user's that isn't answering. */
  const offline = () => {
    const ref = settings().model ?? state.server?.default_model;
    const p = ref ? state.providers.find((x) => x.id === ref.provider) : undefined;
    return p?.offline ? offlineText(p.base_url) : null;
  };
  const draftBotId = () => {
    const c = workspace.panes[pane.paneId]?.content;
    return c?.type === "chat" && !c.sessionId ? c.draft?.botId : undefined;
  };
  const room = () => isRoom(info());
  const dm = () => isBotDm(info());
  const channel = () => info()?.kind === "channel";
  const bot = () => (channel() ? undefined : botById(info()?.bot_id ?? draftBotId()));
  const yolo = () => !channel() && serverPermission(settings().permission) === "auto";
  /** Stricter than usual: a small sign says so, where the name leaves it room. */
  const strict = () => {
    const mode = !channel() && !dm() && !priv() && serverPermission(settings().permission);
    return mode === "ask" || mode === "read_only" ? PERMISSIONS.find((p) => p.value === mode) : undefined;
  };
  /** Fast mode is on and the model offers it (elsewhere it does nothing, so nothing shows). */
  const fast = () => !channel() && settings().fast && fastAvailable(pane.paneId);
  const compact = () => compactHead() || pane.narrow();
  const priv = () => isPrivatePane(pane.paneId);
  const effortScope = () => {
    const chat = info();
    if (priv() || chat?.private) return "chat";
    if (!chat) return draftBotId() ? "chat" : "draft";
    return chat.kind === "chat" && !chat.parent_id && !chat.internal ? "remembered" : "chat";
  };
  const busy = () => isBusy(info());
  /** Nothing but the start page: closing it would only bring the same page. */
  const atStart = () => pane.count() < 2 && !info() && !priv() && !draftBotId();
  let modelBtn: HTMLButtonElement | undefined;
  /** The model line under the title (what narrow tiles show instead of the chip). */
  let subBtn: HTMLButtonElement | undefined;
  let optsBtn: HTMLButtonElement | undefined;
  let titleBtn: HTMLButtonElement | undefined;

  const visible = (el: HTMLElement | undefined): el is HTMLElement => !!el && el.offsetParent !== null;
  const headEl = () => document.querySelector<HTMLElement>(`[data-pane-id="${pane.paneId}"] .pane-head`) ?? undefined;

  onMount(() => {
    const off = onPaneAction(pane.paneId, (a: PaneAction, afterClose) => {
      if (a === "voice") return closePop();
      if (/^(find|goal|work|waiting|helpers)$/.test(a)) return;
      if (a === "rename") {
        if (info()) setEditing(true);
        return;
      }
      const anchor = visible(modelBtn) ? modelBtn : visible(subBtn) ? subBtn : visible(optsBtn) ? optsBtn : titleBtn ?? headEl();
      if (a === "model" || a === "thinking") {
        if (!anchor || (afterClose && !thinkControl())) return;
        setPop({ kind: "model", anchor, focus: a === "thinking" ? "thinking" : undefined, afterClose });
        return true;
      }
      const options = visible(optsBtn) ? optsBtn : titleBtn ?? headEl();
      if (options) setPop({ kind: "options", anchor: options, focus: a === "permission" || a === "fast" || a === "folder" ? a : "context" });
    });
    onCleanup(off);
  });

  const onHeadDown = (e: PointerEvent) => {
    const t = e.target as HTMLElement;
    if (t.closest("button:not(.title-btn, .head-state), input, a, [data-nodrag]")) return;
    pane.startDrag(e);
  };

  const openOptions = (anchor: HTMLElement, focus?: "permission") => setPop(pop()?.kind === "options" ? null : { kind: "options", anchor, focus });
  /** On a computer a name (its header moves and maximizes the tile, ⋯ has the menu); under a finger the way into the menu. */
  const titleButton = (fallback: string, text?: () => string) => (
    <Show
      when={editing() && info()}
      fallback={compact() || touchUi() ?
        <button
          ref={titleBtn}
          type="button"
          class="title-btn"
          classList={{ "title-menu": compact() }}
          aria-haspopup="dialog"
          aria-expanded={pop()?.kind === "options"}
          disabled={!compact() && !info() && !priv()}
          aria-label={`${text?.() || info()?.title || fallback}: options`}
          onClick={(e) => openOptions(e.currentTarget, (e.target as Element).closest(".title-perm") ? "permission" : undefined)}
        >
          <span class="title-room">
            <span class="title-text">{text?.() || info()?.title || fallback}</span>
            <Show when={compact() && strict()}>{(p) => <span class="title-perm"><Icon name={p().icon} size={13} aria-label={`${p().label}. ${p().short}.`} /></span>}</Show>
          </span>
          <Show when={yolo() && compact()}>
            <Icon name="shieldOff" size={12} stroke={2} class="title-yolo" aria-label={`YOLO. ${YOLO_HELP}.`} />
          </Show>
          <Show when={fast() && compact()}><Icon name="fast" size={12} class="title-fast fast-mark" aria-label="Fast mode" /></Show>
          <Show when={compact()}><Icon name="chevronDown" size={12} class="title-chev" /></Show>
        </button>
        : <span class="title-btn"><span class="title-text">{text?.() || info()?.title || fallback}</span></span>
      }
    >
      <TitleEditor
        value={info()!.title}
        onDone={(v) => {
          setEditing(false);
          if (v !== null && v.trim() && v.trim() !== info()!.title) void renameSession(info()!.id, v.trim());
        }}
      />
    </Show>
  );

  const modelSub = () => (
    <button ref={subBtn} type="button" class="model-sub" aria-label={`Model for this chat: ${modelLabel(settings().model)}`} aria-haspopup="menu" onClick={(e) => setPop({ kind: "model", anchor: e.currentTarget })}>
      <span>{modelLabel(settings().model)}</span>
      <Show when={thinkShort()}>
        <span class="model-sub-think">{thinkShort()}</span>
      </Show>
      <Show when={fast()}>
        <Icon name="fast" size={11} class="fast-mark" aria-label="Fast mode" />
      </Show>
      <Icon name="chevronDown" size={11} />
    </button>
  );

  /** What this chat is doing, in the words of its row and its tab: under its name, or beside it where the header is
   *  wide enough. At rest `rest` stands there, in a tile. */
  const now = windowState(() => terseHead(pane) ? undefined : info()?.id);
  const under = (rest: () => JSX.Element) => (
    <Show when={now()} fallback={<Show when={!compact()}>{rest()}</Show>}>
      {(s) => <StateHere of={s()} info={info()} paneId={pane.paneId} class="head-state" />}
    </Show>
  );

  const thinkShort = () => levelNow(settings().thinking, model());
  /** The thinking level, offered inside the model menu (nothing for models without reasoning modes). */
  const thinkControl = (): ThinkingControl | undefined => {
    const options = thinkingOptions(model());
    return options.length && !channel() ? { level: settings().thinking, options, fallback: model()?.default_thinking, onSelect: (level) => void patchPane(pane.paneId, { thinking: level }) } : undefined;
  };

  return (
    <header
      class="pane-head"
      onPointerDown={onHeadDown}
      classList={{ "has-bot": !!bot(), "is-channel": channel(), busy: busy(), tells: !!now() }}
      style={{ "--bot": bot() ? botColor(bot()!.color) : undefined }}
    >
      <Show when={pane.showMenuButton()}>
        <button type="button" class="icon-btn head-menu" data-keep-focus aria-label="Open sidebar" onClick={() => setDrawerOpen(true)}>
          <Icon name="menu" />
        </button>
      </Show>

      <div class="head-title">
        <Switch
          fallback={
            <div class="title-stack">
              <div class="title-line">
                {titleButton(priv() ? "Private chat" : info() ? "Untitled chat" : "New chat")}
              </div>
              {under(modelSub)}
            </div>
          }
        >
          <Match when={dm()}>
            <span class="head-lock" data-tip="Private conversation between bots">
              <Icon name="lock" size={14} />
            </span>
            <Show
              when={compact()}
              fallback={
                <div class="title-stack">
                  <span class="title-static">{dmLabel(info()!)}</span>
                  {under(() => <span class="head-sub">Private · you can watch</span>)}
                </div>
              }
            >
              <div class="title-stack">
                <div class="title-line">{titleButton("", () => dmLabel(info()!))}</div>
                {under(() => null)}
              </div>
            </Show>
          </Match>
          <Match when={room()}>
            <button type="button" class="head-members" aria-label="Channel members" data-tip="Channel members" aria-haspopup="menu" aria-expanded={pop()?.kind === "members"} onClick={(e) => setPop({ kind: "members", anchor: e.currentTarget })}>
              <AvatarStack ids={info()!.members} size={20} />
            </button>
            <div class="title-stack">
              <div class="title-line">
                {titleButton("Untitled channel")}
              </div>
              {under(() => <span class="head-sub">
                {info()!
                  .members.map((id) => (botById(id) ? "@" + botById(id)!.handle : ""))
                  .filter(Boolean)
                  .join(" ")}
              </span>)}
            </div>
          </Match>
          <Match when={bot()}>
            <span class="head-av" aria-hidden="true"><BotAvatar bot={bot()} size={26} /></span>
            <div class="title-stack">
              <div class="title-line">
                <Show
                  when={compact()}
                  fallback={
                    <>
                      <span class="bot-name">{bot()!.name}</span>
                      <Show when={info()?.title}>
                        <span class="bot-sep">·</span>
                        {titleButton("")}
                      </Show>
                    </>
                  }
                >
                  {titleButton(bot()!.name)}
                </Show>
              </div>
              {under(modelSub)}
            </div>
          </Match>
        </Switch>
        <Show when={priv()}>
          <span class="private-badge">
            <Icon name="veil" size={13} />
            <span>Private</span>
          </span>
        </Show>
      </div>

      <div class="head-controls">
        <Show when={yolo() && !compact() && !dm() && !priv()}>
          <button
            type="button"
            class="yolo-badge"
            aria-label="YOLO is on. Change permissions for this chat"
            data-tip={`YOLO. ${YOLO_HELP}.`}
            onClick={(e) => setPop({ kind: "options", anchor: e.currentTarget, focus: "permission" })}
          >
            <Icon name="shieldOff" size={12} stroke={2} />
            <span>YOLO</span>
          </button>
        </Show>
        <Show when={!compact() && strict()}>
          {(p) => (
            <button type="button" class="icon-btn perm-sign" aria-label={`${p().label}. Change permissions for this chat`} data-tip={`${p().label}. ${p().short}.`}
              onClick={(e) => setPop({ kind: "options", anchor: e.currentTarget, focus: "permission" })}>
              <Icon name={p().icon} size={15} />
            </button>
          )}
        </Show>
        <Show when={!channel() && !compact()}>
          <button
            ref={modelBtn}
            type="button"
            class="model-chip"
            aria-haspopup="menu"
            aria-expanded={pop()?.kind === "model"}
            aria-label={`Model for this chat: ${modelLabel(settings().model)}`}
            data-tip={
              `${[modelLabel(settings().model), thinkShort()].filter(Boolean).join(", ")}. Change the model for this chat only` +
              (fast() ? " · fast mode may cost extra" : "") +
              (offline() ? ` · ${offline()}` : "")
            }
            onClick={(e) => setPop({ kind: "model", anchor: e.currentTarget })}
          >
            <Show when={fast()}>
              <Icon name="fast" size={12} class="fast-mark" aria-label="Fast mode" />
            </Show>
            <Show when={offline()}>
              <i class="model-chip-off" aria-label={offline()!} />
            </Show>
            <span class="model-chip-name">{modelLabel(settings().model)}</span>
            <Show when={thinkShort()}>
              <span class="model-chip-think">{thinkShort()}</span>
            </Show>
            <Icon name="chevronDown" size={12} class="chip-chev" />
          </button>
        </Show>
        <Show when={!compact()}>
          <button
            ref={optsBtn}
            type="button"
            class="icon-btn opts-btn"
            aria-haspopup="dialog"
            aria-expanded={pop()?.kind === "options"}
            aria-label="Chat options"
            data-tip="Options"
            onClick={(e) => openOptions(e.currentTarget)}
          >
            <Icon name="more" size={17} />
          </button>
        </Show>
        <FullScreenButton />
        <Show when={!atStart()}>
          <button type="button" class="icon-btn head-close" aria-label={priv() ? "Close & delete" : "Close tile"} data-tip={priv() ? "Close & delete" : "Close tile"} data-kbd={`${ALT} W`} onClick={() => void requestClosePane(pane.paneId)}>
            <Icon name="x" size={15} />
          </button>
        </Show>
        <Show when={newInHeader() && pane.showMenuButton()}><NewTileButton /></Show>
      </div>

      <Show when={pop()} keyed>
        {(p) => (
          <Popover
            anchor={p.anchor}
            placement="bottom-end"
            within={ownTile(p.anchor)}
            onClose={closePop}
            class={p.kind === "model" ? "pop-model" : p.kind === "options" ? "pop-options" : "menu-pop chat-members-menu"}
            label={p.kind === "model" ? "Model" : p.kind === "options" ? "Chat options" : "Members"}
          >
            <Switch>
              <Match when={p.kind === "model"}>
                <ModelMenu current={settings().model} onSelect={(m) => patchPane(pane.paneId, { model: m })} onClose={closePop}
                  thinking={thinkControl()} effortScope={effortScope()} focusThinking={p.focus === "thinking"}
                  fast={!channel() && fastAvailable(pane.paneId) ? fast() : undefined}
                  onFast={(on) => void setPaneFast(pane.paneId, on)} />
              </Match>
              <Match when={p.kind === "options"}>
                <OptionsGate
                  paneId={pane.paneId}
                  session={props.session}
                  model={
                    !channel() && !visible(modelBtn) && !visible(subBtn)
                      ? {
                          label: modelLabel(settings().model),
                          detail: thinkShort(),
                          fast: fast(),
                          onChange: () => requestAnimationFrame(() => setPop({ kind: "model", anchor: p.anchor })),
                        }
                      : undefined
                  }
                  focus={p.focus === "thinking" ? undefined : p.focus}
                  onClose={() => setPop(null)}
                  onRename={() => setEditing(true)}
                />
              </Match>
              <Match when={p.kind === "members" && props.session}>
                <Menu onClose={() => setPop(null)} items={memberItems(props.session!)} />
              </Match>
            </Switch>
          </Popover>
        )}
      </Show>
    </header>
  );
}

function memberItems(session: SessionState): MenuItem[] {
  const members = session.info.members;
  const items: MenuItem[] = [{ heading: "Channel members" }];
  if (state.bots.some(b => !members.includes(b.id))) items.push({ heading: "New members can read earlier messages." });
  for (const b of state.bots) {
    const on = members.includes(b.id);
    items.push({
      label: `${avatarGlyph(b.avatar)} ${b.name}`.trim(),
      description: b.role ? `@${b.handle} · ${b.role}` : `@${b.handle}`,
      checked: on,
      disabled: on && members.length <= 1,
      onSelect: () => setChannelMembers(session.info.id, on ? members.filter((m) => m !== b.id) : [...members, b.id]),
    });
  }
  if (!state.bots.length) items.push({ label: "Create a bot first…", icon: "bot", onSelect: () => openBotEditor() });
  return items;
}

function TitleEditor(props: { value: string; onDone: (v: string | null) => void }) {
  let input!: HTMLInputElement;
  let done = false;
  const finish = (v: string | null) => {
    if (done) return;
    done = true;
    props.onDone(v);
  };
  onMount(() => {
    input.focus();
    input.select();
  });
  return (
    <input
      ref={input}
      class="title-input"
      value={props.value}
      aria-label="Chat title"
      onKeyDown={(e) => {
        if (e.key === "Enter") finish(e.currentTarget.value);
        else if (e.key === "Escape") {
          e.stopPropagation();
          finish(null);
        }
      }}
      onBlur={(e) => finish(e.currentTarget.value)}
    />
  );
}
