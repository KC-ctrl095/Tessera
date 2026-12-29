// A call that waits for the person's yes. Loaded with the first turn at work (Transcript.tsx).
import { For, Show, createEffect, createMemo, createSignal, createUniqueId, on, onCleanup, onMount, untrack } from "solid-js";
import type { ApprovalDecision } from "../../proto/ApprovalDecision";
import type { ApprovalRequest } from "../../proto/ApprovalRequest";
import { quoted, visible, wants } from "../../lib/askWords";
import { ensureMachines, isMachineTool, machineCall } from "../../lib/machines";
import { answering, cardAnswered, cardShown, pressedTwice, tooSoon } from "../../lib/cardKeys";
import { pressable, tooEarly } from "../../lib/cardPress";
import { api, onBootstrapped, state, type SessionState } from "../../lib/store";
import { prettyArgs } from "../../lib/tools";
import { errorMessage, toast, toastError } from "../../lib/ui";
import { truncate } from "../../lib/util";
import { ALT } from "../TopBar";
import { Icon, type IconName } from "../icons";
import { terseHead, usePane } from "../PaneContext";
import { NeedKey } from "./NeedKey";
import "../../styles/ask.css";

/** While the card has the keyboard. A letter typed into a message box never gets here. */
const KEYS: Readonly<Record<string, ApprovalDecision>> = { y: "allow", a: "allow_session", n: "deny" };

/** What the chat's folder brings for Claude Code (engine/claude_code/folder.rs): yes and no both hold until it changes. */
const SETUP = "folder_setup";

/** A size stays in one piece at the end of a line. */
const inPiece = (s: string) => s.replace(/(\d) (?=[KMGT]?B\b)/g, "$1\u00a0");

export function ApprovalCard(props: { session: SessionState; paneId: string; request: ApprovalRequest; onAnswer: () => void }) {
  const [busy, setBusy] = createSignal<ApprovalDecision | null>(null);
  const [open, setOpen] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const id = createUniqueId();
  let card!: HTMLDivElement;
  const pane = usePane();
  const r = () => props.request;
  // (The one before it often looked the same: without its number it seems that the answer did nothing.)
  const nth = untrack(() => place(props.session, r().id));
  const what = createMemo(() => {
    const w = wants(r(), props.session.info.cwd);
    return nth > 1 ? { ...w, title: `Question ${nth}: ${w.title}` } : w;
  });
  // After fifteen minutes it can only be allowed once. The button stays in its place, it only stops working.
  const offered = !untrack(r).once;
  // It says what it covers, and goes on saying it once it is off.
  const covers = untrack(r).covers_short;
  const setup = untrack(r).tool === SETUP;
  if (isMachineTool(props.request.tool)) ensureMachines();
  /** Whose it is from then on: never more than who asked. */
  const whose = untrack(r).helper ? "for this helper" : untrack(() => props.session.info.kind) === "channel" ? "for this bot" : "in this chat";
  onMount(() => {
    keepWhole(card, () => [open(), failed(), waits(), r(), terseHead(pane)]);
    cardShown(props.paneId, card);
    pressable(card);
  });
  onCleanup(() => { if (busy()) cardAnswered(); });

  /** Pressed without a connection: it goes once there is one, and can be changed until then. Never kept over a restart of the app: an old yes must not run a command later. */
  const waits = () => !!busy() && state.conn.state !== "connected";
  let asked = false;
  const send = async (d: ApprovalDecision, late = false) => {
    if (d === "allow_session" && r().once) return void setBusy(null);
    try {
      await api.respondApproval(props.session.info.id, r().id, d);
      props.onAnswer();
    } catch (e) {
      const { code } = e as { code?: string };
      if (code === "not_sent" && waits()) return void (asked = true);
      setBusy(null);
      // Decided elsewhere meanwhile, by a message or the clock: the server says what became of it.
      if (code === "conflict") return void toast({ level: "info", message: errorMessage(e) });
      // Somebody was faster on another device.
      if (late && code === "not_found") return;
      setFailed(true);
      toastError(e, "Could not send your answer");
    }
  };
  // Connected, and what was answered elsewhere meanwhile is known: then this card is gone.
  onCleanup(onBootstrapped(() => { if (asked && busy()) void send(busy()!, true); asked = false; }));
  const decide = async (d: ApprovalDecision) => {
    if ((busy() && !waits()) || (d === "allow_session" && r().once) || pressedTwice()) return;
    answering(props.paneId);
    setBusy(d);
    setFailed(false);
    if (waits()) asked = true;
    else await send(d);
  };
  const onKey = (e: KeyboardEvent) => {
    const d = KEYS[e.key.toLowerCase()];
    if (!d || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    if (!e.repeat && !tooSoon(e, tooEarly(card))) void decide(d);
  };
  const Answer = (b: { of: ApprovalDecision; key: string; icon: IconName; words: string; off?: string | false }) => (
    <button type="button" class="btn" classList={{ "btn-primary": b.of === "allow" }} data-answer={b.of} disabled={!!busy() && !waits()} aria-disabled={!!b.off} data-tip={b.off || undefined} onClick={() => void decide(b.of)}>
      <NeedKey icon={b.icon} key={b.off ? undefined : b.key} busy={busy() === b.of} />
      {b.words}
    </button>
  );

  return (
    <div ref={card} class="need-card approval" tabIndex={0} onKeyDown={onKey} role="group" aria-labelledby={id}>
      <p class="need-title" classList={{ own: what().own }} id={id}>
        <Icon name="shield" size={16} stroke={1.8} aria-label="Needs your approval:" />
        {inPiece(what().title)}
      </p>
      <Show when={what().exact}>
        <Exact class="approval-summary" prose={what().prose} text={what().exact} />
      </Show>
      <Show when={what().why || what().where || r().helper}>
        <p class="need-why approval-reason">
          <Show when={what().why}><span>{inPiece(what().why)}</span></Show>
          <Show when={what().where}><span class="need-where">{what().where}</span></Show>
          <Show when={r().helper}><span class="need-where">for the helper {quoted(truncate(r().helper!, 60))}</span></Show>
        </p>
      </Show>
      <Show when={waits()}><p class="need-why" role="status">Not sent yet</p></Show>
      <Show when={failed()}><p class="need-why danger-text" role="alert">Your answer didn't arrive. Try again.</p></Show>
      <div class="need-actions approval-actions">
        <Answer of="allow" key="Y" icon="check" words={setup ? "Use it" : what().yes ?? "Allow once"} />
        <Show when={offered}><Answer of="allow_session" key="A" icon="shieldCheck" words={`Allow ${covers ? `${covers} ` : ""}${whose}`} off={r().once && "Waited too long, now only once"} /></Show>
        <Answer of="deny" key="N" icon="x" words={setup || what().yes ? "Not now" : "Deny"} />
        {/* The way here, where the keys are once one is here. */}
        <kbd class="need-way" aria-hidden="true">{ALT} U</kbd>
        <button type="button" class="btn btn-ghost need-details" aria-expanded={open()} onClick={() => setOpen(!open())}>
          Details<Icon name="chevronDown" size={14} />
        </button>
      </div>
      <Show when={open()}><Details request={r()} folder={props.session.info.cwd} offered={offered} whose={whose} /></Show>
    </div>
  );
}

/** What is higher than its frame says so until its end has been seen, however empty the lines in between are. */
function Exact(props: { text: string; class?: string; prose?: boolean }) {
  const [more, setMore] = createSignal(false);
  let el!: HTMLPreElement, seen = false;
  onMount(() => {
    const card = el.closest<HTMLElement>(".need-card")!, actions = card.querySelector(".need-actions")!;
    const look = (e?: Event | ResizeObserverEntry[]) => {
      // In the lowest view the card itself scrolls, under its answers.
      const under = card.dataset.low === "all" && el.parentElement === card ? el.getBoundingClientRect().bottom - actions.getBoundingClientRect().top : el.scrollHeight - el.clientHeight - el.scrollTop;
      if (under <= 12 && e instanceof Event) seen = true;
      setMore(under > 12 && !seen);
    };
    const sizes = new ResizeObserver(look);
    sizes.observe(el);
    sizes.observe(card);
    for (const e of [el, card]) e.addEventListener("scroll", look, { passive: true });
    createEffect(on(() => props.text, () => { seen = false; look(); }));
    onCleanup(() => { sizes.disconnect(); card.removeEventListener("scroll", look); });
  });
  return <pre ref={el} class={`need-exact ${props.class ?? ""}`} classList={{ prose: props.prose, "goes-on": more() }}>{props.text}</pre>;
}

/** The cards each chat has had in the turn that began at `turn`. */
const cards: Record<string, { turn: number | null; ids: string[] }> = {};
/** Which one of its turn a card is. */
function place({ info, turnStart: turn }: SessionState, id: string) {
  const { ids } = cards[info.id]?.turn === turn ? cards[info.id] : (cards[info.id] = { turn, ids: [] });
  if (!ids.includes(id)) ids.push(id);
  return ids.indexOf(id) + 1;
}

/**
 * However low its tile is, the card is seen whole, down to its buttons, at every size the tile takes: what it is about
 * scrolls inside the card, in the lines the rest of it leaves of the view. For more of them the rest stands closer together,
 * and without room for one line it gives up what can be spared, step by step (`data-low`, styles/ask.css), and what is said
 * for later gives way (`data-asks`, styles/chat.css). What was opened further down (Details) doesn't count.
 */
function keepWhole(card: HTMLElement, changes: () => unknown) {
  const view = card.closest<HTMLElement>(".transcript"), chat = card.closest<HTMLElement>(".chat"), page = card.parentElement!;
  if (!view || !chat) return;
  const fit = () => {
    const [exact, actions, more] = [":scope > .need-exact", ":scope > .need-actions", ".need-more"].map((s) => card.querySelector<HTMLElement>(s));
    const line = exact ? parseFloat(getComputedStyle(exact).lineHeight) : 0;
    for (const [low, asks] of [["", ""], ["close", ""], ["bare", ""], ["bare", "alone"], ["all", "all"]]) {
      card.toggleAttribute("data-low", !!low);
      if (low) card.dataset.low = low;
      chat.dataset.asks = asks;
      const room = view.clientHeight - parseFloat(getComputedStyle(page).paddingBottom) - 6;
      const left = room - card.offsetHeight + (exact?.offsetHeight ?? 0) + (more ? more.offsetHeight + 10 : 0);
      // Where it goes on under the buttons it stops in the middle of a line, as everywhere: there is more.
      const seen = exact && low === "all" ? room - actions!.offsetHeight - exact.offsetTop - 6 : 0;
      card.style.setProperty("--answers", `${actions!.offsetHeight}px`);
      card.style.setProperty("--need-h", `${Math.floor(left)}px`);
      card.style.setProperty("--room", `${room - (seen > line && seen < exact!.scrollHeight - 12 ? (seen - 0.6 * line) % line : 0)}px`);
      // (Closer together costs only air: worth it for every line. What says something goes for the first one alone.)
      if (left >= (exact ? Math.min(exact.scrollHeight, low ? 1.6 * line + 10 : 0.4 * view.clientHeight) : 0)) break;
    }
  };
  const sizes = new ResizeObserver(fit);
  sizes.observe(view);
  createEffect(() => { changes(); fit(); });
  // (The next one can be there already.)
  onCleanup(() => { sizes.disconnect(); if (![...chat.querySelectorAll(".approval")].some((c) => c !== card)) chat.removeAttribute("data-asks"); });
}

/** For whoever looks closer: all that is behind it, and the call as it was made. */
function Details(props: { request: ApprovalRequest; folder?: string; offered: boolean; whose: string }) {
  const r = () => props.request;
  const machine = () => (isMachineTool(r().tool) ? machineCall(r().arguments, r().summary).machine : null);
  const facts = () => ([
    ["Folder", r().folder || (machine() || r().helper ? "" : props.folder)],
    ["Computer", machine() ?? state.server?.name],
    ["Tool", r().tool === SETUP ? "" : r().tool],
  ] as const).filter(([, v]) => v);
  return (
    <div class="need-more">
      <For each={(r().more ?? "").split("\n").filter(Boolean)}>{(line) => <p>{line}</p>}</For>
      <Show when={props.offered}>
        <p>{r().once ? "It has waited too long to be allowed for the whole chat." : `Allowed ${props.whose}, that covers ${r().covers || "requests like this one"}.`}</p>
      </Show>
      <dl>
        <For each={facts()}>{([name, value]) => <><dt>{name}</dt><dd>{value}</dd></>}</For>
      </dl>
      <Show when={r().tool !== SETUP}><Exact text={visible(prettyArgs(r().arguments))} /></Show>
    </div>
  );
}
