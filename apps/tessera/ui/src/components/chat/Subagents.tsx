import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount, untrack } from "solid-js";
import type { Entry } from "../../proto/Entry";
import type { SessionInfo } from "../../proto/SessionInfo";
import { handoffReply } from "../../lib/handoffIndex";
import { abortSession } from "../../lib/actions";
import { onPaneAction } from "../../lib/bus";
import { confirmDialog, toastError } from "../../lib/ui";
import { api, botById, ensureLoaded, isBusy, onSessionRemoved, plainText, removedSince, serverGeneration, sessionEventClock, state, upsertSession, type SessionState } from "../../lib/store";
import { connectionGeneration } from "../../lib/connectionGeneration";
import { argsObject, notRun, toolPresentation, toolSummary } from "../../lib/tools";
import type { BotReply, UserEntry } from "../../lib/transcript";
import { useClock } from "../../lib/clock";
import { chatState, lasts, stateWords } from "../../lib/chatState";
import { openSession } from "../../lib/workspace";
import { Icon, Tessellate } from "../icons";
import { usePane } from "../PaneContext";
import { VirtualList } from "../VirtualList";
import { Markdown } from "./Markdown";
import type { ToolView } from "./ToolCard";
import { botsWorkingFor, childSessions, handoffOf, isHelperStart, listed, otherWork } from "./SubagentGate";
import { helperStatus, type ChildStatus } from "../../lib/helperStatus";
import { HelperCard } from "./HelperCard";

export interface ChildRef {
  name: string;
  sessionId: string | null;
  background: boolean;
}

/** `details.subagents` of a finished `agent` call. */
export function detailsChildren(details: unknown): ChildRef[] | null {
  const list = (details as { subagents?: unknown } | undefined)?.subagents;
  if (!Array.isArray(list)) return null;
  const seen = new Set<string>();
  return list.flatMap((x) => {
    const o = (x ?? {}) as { name?: unknown; session_id?: unknown; background?: unknown };
    const sessionId = typeof o.session_id === "string" && o.session_id ? o.session_id : null;
    if (sessionId && seen.has(sessionId)) return [];
    if (sessionId) seen.add(sessionId);
    return [{ name: typeof o.name === "string" ? o.name : "Helper", sessionId, background: !!o.background }];
  });
}

/** Helpers linked to a call, independent of engine/provider. */
const helpersOf = (parentId: string, callId: string) => childSessions(parentId).filter((i) => i.parent_call === callId);

/** Session ids some other `agent` call of this chat already reported. */
function claimedElsewhere(s: SessionState, callId: string): Set<string> {
  const out = new Set<string>();
  for (const [id, r] of Object.entries(s.results)) {
    if (id === callId) continue;
    for (const c of detailsChildren(r.details) ?? []) if (c.sessionId) out.add(c.sessionId);
  }
  return out;
}

const childName = (i: SessionInfo | undefined, fallback: string) => i?.title?.replace(/^↳\s*/, "").trim() || fallback;

const sameRefs = (a: ChildRef[], b: ChildRef[]) => a.length === b.length && a.every((r, i) => r.sessionId === b[i].sessionId && r.name === b[i].name && r.background === b[i].background);

/** Existing wire facts only: details, parent_call, then bounded legacy native call matching. */
export function refsForCall(s: SessionState, view: ToolView, ts?: number): ChildRef[] {
  const detailed = detailsChildren(view.result?.details);
  const refs = [...(detailed ?? [])];
  for (const i of helpersOf(s.info.id, view.id)) {
    if (!refs.some((r) => r.sessionId === i.id)) refs.push({ name: "Helper", sessionId: i.id, background: true });
  }
  const cliCall = /^(Task|Agent)$/.test(view.name) && !Array.isArray(argsObject(view.args)?.tasks);
  if (refs.length || detailed || view.status === "preparing" || cliCall) return refs;
  const calls = s.entries.flatMap((e) => e.kind === "assistant" ? e.content.flatMap((p) => p.type === "tool_call" && isHelperStart(p.name, p.arguments) && !(/^(Task|Agent)$/.test(p.name) && !Array.isArray(argsObject(p.arguments)?.tasks)) ? [{ id: p.id, ts: e.ts, args: p.arguments }] : []) : []);
  if (!calls.some((c) => c.id === view.id)) calls.push({ id: view.id, ts: ts ?? 0, args: view.args });
  const names = (args: unknown): string[] => {
    const tasks = argsObject(args)?.tasks;
    return Array.isArray(tasks) ? tasks.flatMap((t) => typeof t?.name === "string" ? [t.name] : []) : [];
  };
  const taken = claimedElsewhere(s, view.id);
  for (const i of childSessions(s.info.id)) {
    if (i.parent_call || taken.has(i.id)) continue;
    const candidates = calls.filter((c) => c.ts <= i.created_at);
    const named = candidates.filter((c) => names(c.args).includes(childName(i, "")));
    // Names are not unique, and several calls can share one assistant timestamp.
    // Infer only a unique eligible match; ambiguous children stay in the top bar
    // until parent_call/result metadata supplies their real call association.
    const matches = named.length ? named : candidates;
    const owner = matches.length === 1 ? matches[0] : undefined;
    if (owner?.id === view.id) refs.push({ name: childName(i, "Helper"), sessionId: i.id, background: true });
  }
  return refs;
}

/**
 * What a subagent is for, as a label (`Explore`, `Plan`, a defined agent's name). The default kind
 * (`general-purpose`) says nothing: no label, it is just a subagent.
 */
const roleLabel = (role: string | null | undefined): string => {
  const r = role?.trim().replace(/[-_]+/g, " ") ?? "";
  if (!r || /^general( purpose)?$/i.test(r)) return "";
  return r[0].toUpperCase() + r.slice(1);
};

export function confirmStopAll(server: number, id: string) {
  if (server !== serverGeneration()) return false;
  // SessionInfo reports live work, not whether the chat has scheduled wakes.
  const chat = state.sessions[id]?.info, work = chat ? otherWork(chat) : [];
  return confirmDialog({
    title: "Stop everything?",
    body: work.length ? `This also stops ${listed(work)} in this chat.`
      : "This turn can’t be stopped separately from other work in this chat.",
    confirmLabel: "Stop everything", cancelLabel: "Keep working", danger: true,
  });
}

const peeking = new Map<string, number>();

/** Read a finished helper's metadata without loading its history. */
export function peekSession(id: string) {
  const connection = connectionGeneration(), server = serverGeneration();
  if (state.sessions[id] || peeking.get(id) === connection) return;
  peeking.set(id, connection);
  const before = sessionEventClock;
  void api.getSession(id, Number.MAX_SAFE_INTEGER).then(({ info }) => {
    if (server === serverGeneration() && connection === connectionGeneration() && !state.sessions[id] && !removedSince(id, before)) upsertSession(info);
  }).catch(() => {}).finally(() => {
    if (peeking.get(id) === connection) peeking.delete(id);
  });
}

interface Report {
  name: string;
  took: string | null;
  body: string;
}
/** "48 s", "2 min" as a header says it, in milliseconds. */
const msOf = (took?: string | null) => {
  const m = /^(\d+)\s*(s|min|h)$/.exec(took ?? "");
  return m ? +m[1] * { s: 1000, min: 60_000, h: 3_600_000 }[m[2] as "s" | "min" | "h"] : undefined;
};

/**
 * A subagent report: `[Report from subagent "name" · 7 steps · 2 min ·
 * session ses_…]` followed by the report itself.
 */
function parseReport(text: string): Report {
  const m = /^\[Report from subagent "([^"]*)"([^\]]*)\]\s*/.exec(text);
  if (!m) return { name: "Helper", took: null, body: text };
  return { name: m[1] || "Helper", took: m[2].split("·").map((x) => x.trim()).find((x) => /^\d+\s*(s|min|h)$/.test(x)) ?? null, body: text.slice(m[0].length) };
}

/** A delivered bot reply that says there is no answer (stopped, cut off, failed). */
const NO_BOT_ANSWER = /^@\S+ (was stopped before it replied|was cut off by a server restart|did not (reply|finish)|was removed before it replied)/;

/** Never silently turn a failed child Stop into Stop the entire parent chat. */
async function stopChild(info: SessionInfo) {
  try { await api.abort(info.id); } catch (e) { toastError(e); }
}

/**
 * Live cards for the subagents an `agent` call started: name, status, steps,
 * elapsed time and what each is doing now, with Stop and Open.
 */
export function SubagentCards(props: { session: SessionState; view: ToolView; ts?: number; onSummary: (text: string) => void }) {
  const refs = createMemo(() => refsForCall(props.session, props.view, props.ts), [], { equals: sameRefs });
  createEffect(() => {
    const n = refs().length;
    if (n) return props.onSummary(`Started ${n} helper${n === 1 ? "" : "s"}`);
    const tasks = argsObject(toolPresentation(props.view.name, props.view.args).args)?.tasks;
    props.onSummary(Array.isArray(tasks) && tasks.length ? `Requested ${tasks.length} helper${tasks.length === 1 ? "" : "s"}` : toolSummary(props.view.name, props.view.args));
  });
  return (
    <Show when={refs().length} fallback={<Show when={toolPresentation(props.view.name, props.view.args).helper === "read_only"}><MetadataHelperCard view={props.view} /></Show>}>
      <Show when={refs().length > SWARM} fallback={
        <div class="subagents" role="list" aria-label="Helpers">
          <For each={refs()}>{(r) => <SubagentCard parent={props.session} child={r} />}</For>
        </div>
      }>
        <SwarmGroup parent={props.session} refs={refs()} />
      </Show>
    </Show>
  );
}

/** More than this many subagents collapse into one summary row (a swarm). */
const SWARM = 6;

// Only reports for missing sessions need the parent's history. Index new
// entries once and never subscribe to the contents of old entries.
const helperHistories = new Map<string, {
  entries: readonly Entry[]; first: Entry | undefined; length: number; version: number;
  reports: Map<string, string>;
}>();
onSessionRemoved((id) => helperHistories.delete(id));

function helperHistory(parent: SessionState) {
  const entries = parent.entries, length = entries.length, first = entries[0], version = parent.entriesVersion;
  const id = parent.info.id;
  let index = helperHistories.get(id);
  if (!index || index.entries !== entries || index.first !== first || length < index.length || index.version !== version) {
    index = { entries, first, length: 0, version, reports: new Map() };
    helperHistories.set(id, index);
  }
  const current = index;
  untrack(() => {
    for (let i = current.length; i < length; i++) {
      const e = entries[i];
      if (e.kind === "user" && e.author?.startsWith("subagent:")) {
        current.reports.set(e.author.slice("subagent:".length), parseReport(plainText(e.content)).body);
      }
    }
    current.length = length;
  });
  return current;
}

/** What an agent is told of a helper or a bot that ended before its work did (engine/attempts.rs), and what the person reads. */
const ENDED: [RegExp, string][] = [
  [/^(This attempt|@\S+) was stopped before /, "Stopped"],
  [/^(This attempt was interrupted|@\S+ was cut off) by a server restart/, "Cut off by a restart"],
  [/^This attempt timed out/, "Ran out of time"],
  [/^This attempt exhausted its budget/, "Ran out of steps"],
  [/^This attempt has no confirmed terminal result/, "Did not finish"],
];
const NOTES = "\n\nPartial notes, not a final reply or report:\n\n";
/** How it ended, and what it had found out by then. Null: its work was done. */
function endedEarly(told: string | undefined): { words: string; notes: string } | null {
  if (!told) return null;
  const text = told.replace(/^@\S+ did not finish: /, ""), at = text.indexOf(NOTES), how = at < 0 ? text : text.slice(0, at);
  const words = ENDED.find(([said]) => said.test(how))?.[1] ?? (at < 0 ? "" : how);
  return words ? { words, notes: at < 0 ? "" : text.slice(at + NOTES.length) } : null;
}

/** Live state comes from the session, never from the presence or absence of a report. That one says whether it was stopped. */
export function childStatus(parent: SessionState, r: ChildRef): ChildStatus {
  const info = r.sessionId ? state.sessions[r.sessionId]?.info : undefined;
  const now = info && helperStatus(info);
  if (now === "running" || now === "waiting") return now;
  const rep = r.sessionId ? reportOf(parent, r.sessionId) : undefined, early = endedEarly(rep);
  if (early) return early.words === "Stopped" ? "stopped" : "error";
  if (now) return now;
  if (rep) return DID_NOT_FINISH.test(rep) ? "error" : "ok";
  return "unknown";
}

/** The report a child delivered into its parent, if any (text after the header). */
function reportOf(parent: SessionState, childId: string): string | undefined {
  return helperHistory(parent).reports.get(childId);
}

function countBy(parent: SessionState, refs: ChildRef[]) {
  const c = { running: 0, waiting: 0, ok: 0, stopped: 0, error: 0, unknown: 0 };
  for (const r of refs) c[childStatus(parent, r)]++;
  return c;
}

/** What a running helper is doing, in the words of its own chat's line, and for what it needs a yes. (Its name is beside it.) */
function doingNow(id: string | null | undefined): string {
  const now = chatState(id, true);
  return !now ? "Working" : (now.kind === "needs" ? stateWords(now) : now.words).replace(/^@\S+ is (.)/, (_, c: string) => c.toUpperCase());
}
/** …and for how long it has been doing just that. */
const doingFor = (id: string | null | undefined) => { const now = chatState(id, true); return now ? lasts(now) : ""; };

/** Its agent can stop a helper too. Only where it never did it was the person. */
const stoppedBy = (parent: SessionState) => untrack(() => parent.entries.some((e) => e.kind === "assistant" && e.content.some((p) => {
  const { kind, args } = p.type === "tool_call" ? toolPresentation(p.name, p.arguments) : {};
  return (kind === "agents" || kind === "job") && /^(stop|kill)$/.test(String(argsObject(args)?.action));
}))) ? "Stopped" : "Stopped by you";

/** A swarm: one summary row that opens into a virtualised list of compact rows. */
function SwarmGroup(props: { parent: SessionState; refs: ChildRef[] }) {
  const [open, setOpen] = createSignal(false);
  // Running first, then waiting, then finished — what's happening now on top.
  const sorted = createMemo(() => {
    const rank: Record<ChildStatus, number> = { running: 0, waiting: 1, error: 2, stopped: 3, ok: 4, unknown: 5 };
    return [...props.refs].sort((a, b) => rank[childStatus(props.parent, a)] - rank[childStatus(props.parent, b)]);
  });
  return (
    <div class="swarm" classList={{ open: open() }}>
      <button type="button" class="swarm-head" aria-expanded={open()} onClick={() => setOpen(!open())}>
        <span class="swarm-strip" aria-hidden="true">
          <For each={props.refs.slice(0, 40)}>{(r) => <i class={`sq sq-${statusSq(childStatus(props.parent, r))}`} />}</For>
        </span>
        <span class="swarm-sum">See helpers</span>
        <Icon name="chevronDown" size={13} class="chev" />
      </button>
      <Show when={open()}>
        <VirtualList items={sorted()} rowHeight={52} maxHeight={364} class="swarm-list" label="Helpers">
          {(r) => <SubagentCard parent={props.parent} child={r} />}
        </VirtualList>
      </Show>
    </div>
  );
}

const statusSq = (s: ChildStatus) => (s === "waiting" ? "pending" : s);

function SubagentCard(props: { parent: SessionState; child: ChildRef }) {
  const s = () => (props.child.sessionId ? state.sessions[props.child.sessionId] : undefined);
  const info = () => s()?.info;
  const status = createMemo(() => childStatus(props.parent, props.child));
  const running = () => status() === "running";
  onMount(() => {
    if (props.child.sessionId && !running()) peekSession(props.child.sessionId);
  });
  createEffect(() => {
    if (props.child.sessionId && running()) void ensureLoaded(props.child.sessionId).catch(() => {});
  });
  const now = useClock(running);
  const elapsed = () => {
    const i = info();
    if (!i) return 0;
    return Math.max(0, (running() ? now() : i.updated_at) - i.created_at);
  };
  // Finished, what came out is what counts: the square says that it is done.
  const activity = createMemo(() => {
    const st = s(), at = status();
    if (at === "waiting") return "Waiting for its turn";
    if (at === "running") return [doingNow(props.child.sessionId), doingFor(props.child.sessionId)].filter(Boolean).join(" · ");
    if (at === "stopped") return stoppedBy(props.parent);
    const report = (props.child.sessionId && reportOf(props.parent, props.child.sessionId)) || "", said = gistOf(endedEarly(report)?.words ?? report);
    return said || (at === "error" ? "Did not finish" : at === "ok" ? "" : st ? "Archived" : "Outcome unknown");
  });
  const name = () => childName(info(), props.child.name);
  const role = () => roleLabel(info()?.role);
  return <HelperCard name={name()} role={role()} status={status()} elapsed={status() !== "waiting" ? elapsed() : undefined} activity={activity()} stop={(running() || status() === "waiting") && info() ? () => void stopChild(info()!) : undefined} open={props.child.sessionId ? () => openSession(props.child.sessionId!, { newPane: true }) : undefined} />;
}

/** No independent session means no Open/Stop/Continue controls. */
function MetadataHelperCard(props: { view: ToolView }) {
  const args = () => argsObject(props.view.args) ?? {};
  const run = () => (props.view.result?.details as { subagent?: { type?: string; description?: string; tool_uses?: number; duration_ms?: number; status?: string; background?: boolean } } | undefined)?.subagent;
  const tasks = () => { const list = argsObject(toolPresentation(props.view.name, props.view.args).args)?.tasks;
    return Array.isArray(list) && list.length ? list as { name?: string; agent?: string }[] : [{ name: run()?.description ?? "Helper" }]; };
  const running = () => props.view.status === "running";
  const now = useClock(running);
  const status = (): ChildStatus => running() ? "running" : props.view.status === "stopped" ? "stopped" : props.view.status === "error" ? "error" : props.view.status === "approval" ? "waiting" : props.view.status === "ok" && !run()?.background ? "ok" : "unknown";
  const activity = () => running() ? (props.view.live?.output ?? "").split("\n").filter(Boolean).at(-1)?.replace(/^[→·]\s*/, "") || "Working" : props.view.status === "approval" ? "Needs approval" : props.view.status === "preparing" || props.view.status === "pending" ? "Not started" : props.view.status === "stopped" ? "Stopped" : props.view.status === "refused" ? notRun(plainText(props.view.result!.content))! : status() === "error" ? "Failed" : status() === "ok" ? "" : "Outcome unknown";
  return <div class="subagents" role="list" aria-label="Helpers"><For each={tasks()}>{(task) => <HelperCard name={task.name ?? "Helper"} role={roleLabel((args().subagent_type as string | undefined) ?? task.agent ?? run()?.type)} status={status()} elapsed={running() && props.view.live ? Math.max(0, now() - props.view.live!.startedAt) : run()?.duration_ms} activity={activity()} />}</For></div>;
}

const DID_NOT_FINISH = /^The subagent did not finish/m;

/** The report as one plain line (no markdown marks, no code): the collapsed card's second line. */
function gistOf(md: string): string {
  const t = md
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > 240 ? t.slice(0, 240) : t;
}

/**
 * Reports of helpers that no step of this chat lists (their call is further back, or was one of another chat): the
 * same row as under the step that started them. Its chat holds the whole of it; without one the words open here.
 */
function ReportRow(props: { entry: UserEntry; childId: string }) {
  const report = createMemo(() => parseReport(plainText(props.entry.content)));
  const [open, setOpen] = createSignal(false);
  onMount(() => peekSession(props.childId));
  const info = () => state.sessions[props.childId]?.info;
  const early = createMemo(() => endedEarly(report().body));
  const status = () => (early()?.words === "Stopped" ? "stopped" : early() || DID_NOT_FINISH.test(report().body) ? "error" : "ok");
  return <>
    <HelperCard name={childName(info(), report().name)} status={status()} elapsed={msOf(report().took)} activity={gistOf(early()?.words ?? report().body)}
      open={() => info() ? openSession(props.childId, { newPane: true }) : setOpen(!open())} />
    <Show when={open()}><div class="report-body"><Markdown text={early() ? early()!.notes || early()!.words : report().body} answer /></div></Show>
  </>;
}

/** What helpers reported, delivered into the chat. */
export function Reports(props: { items: { entry: UserEntry; childId: string }[] }) {
  return <div class="subagents reports" role="list" aria-label="Helpers"><For each={props.items}>{(r) => <ReportRow {...r} />}</For></div>;
}

/** The rows of the bar's list, and its own line over them. */
const BAR_ROW = 32, BAR_HEAD = 38;

/**
 * The subagents at work, pinned under the header while any are running (or
 * waiting for a slot): one slim line that opens into a row each — name, what
 * it is doing, how long — and a tap on a row opens that subagent's chat.
 * Nothing renders (and nothing ticks) when none are active.
 */
export function SubagentBar(props: { session: SessionState }) {
  const active = createMemo(
    () =>
      childSessions(props.session.info.id)
        .map((i): ChildRef => ({ name: childName(i, "Helper"), sessionId: i.id, background: true }))
        .filter((r) => {
          const st = childStatus(props.session, r);
          return st === "running" || st === "waiting";
        })
        // What is happening now first; the order of starting otherwise.
        .sort((a, b) => Number(childStatus(props.session, a) === "waiting") - Number(childStatus(props.session, b) === "waiting")),
    [],
    { equals: sameRefs },
  );
  // Bots working on something this chat handed them: in the same bar, with Stop.
  const bots = createMemo(() => botsWorkingFor(props.session.info.id).map((i): ChildRef => ({ name: botLabel(i), sessionId: i.id, background: true })), [], { equals: sameRefs });
  return (
    <Show when={active().length || bots().length}>
      <SubagentBarBody session={props.session} refs={active()} bots={bots()} />
    </Show>
  );
}

function SubagentBarBody(props: { session: SessionState; refs: ChildRef[]; bots: ChildRef[] }) {
  // It starts folded, as one line of names, so it never pushes the chat down by itself. Once you open it, it stays open.
  const [open, setOpen] = createSignal(false);
  const toggle = () => setOpen(!open());
  // "Waiting for 3 helpers", pressed in the header or over the message box, leads here.
  onCleanup(onPaneAction(usePane().paneId, (a) => { if (a === "helpers") return toggle(), true; }));
  const counts = createMemo(() => countBy(props.session, props.refs));
  const summary = () =>
    [counts().running ? `${counts().running} working` : "", counts().waiting ? `${counts().waiting} waiting` : "", props.bots.length ? `${props.bots.length} ${props.bots.length === 1 ? "bot" : "bots"} working` : ""]
      .filter(Boolean)
      .join(" · ");
  const all = createMemo(() => [...props.bots, ...props.refs]);
  // As many as there is room for in half of the tile. With more, half of the next one says so.
  const [high, setHigh] = createSignal(0);
  let bar!: HTMLElement;
  onMount(() => {
    const ro = new ResizeObserver(([tile]) => setHigh(tile.contentRect.height));
    ro.observe(bar.closest(".pane")!);
    onCleanup(() => ro.disconnect());
  });
  const room = () => (Math.max(3, Math.floor((high() / 2 - BAR_HEAD) / BAR_ROW)) - .5) * BAR_ROW;
  return (
    <section ref={bar} class="agents-bar" classList={{ open: open() }} aria-label="Helpers at work">
      <div class="agents-in">
        <button type="button" class="agents-head" aria-expanded={open()} onClick={toggle}>
          <Tessellate size={9} />
          <span class="agents-label">Helpers</span>
          <span class="agents-sum">{summary()}</span>
          <Show when={!open()}>
            <span class="agents-names">{all().map((r) => r.name).join(" · ")}</span>
          </Show>
          <span class="spacer" />
          <Icon name="chevronDown" size={13} class="chev" />
        </button>
        <Show when={open()}>
          <VirtualList items={all()} rowHeight={BAR_ROW} maxHeight={room()} class={`agents-rows${all().length * BAR_ROW <= room() ? " whole" : ""}${all().length <= 2 ? " short" : ""}`} label="Helpers at work">
            {(r) => (props.bots.includes(r) ? <BotRow child={r} /> : <AgentRow parent={props.session} child={r} />)}
          </VirtualList>
        </Show>
      </div>
    </section>
  );
}

/** One active subagent: its state, name, what it is doing, elapsed; the whole row opens its chat. */
function AgentRow(props: { parent: SessionState; child: ChildRef }) {
  const id = () => props.child.sessionId;
  const s = () => (id() ? state.sessions[id()!] : undefined);
  const st = () => childStatus(props.parent, props.child);
  // Its tool calls and stream reach the row once it is loaded (also when it starts after we showed it waiting).
  createEffect(() => {
    if (id() && st() === "running") void ensureLoaded(id()!).catch(() => {});
  });
  return (
    <div class="agent-row bot-row helper-row" data-status={st()}>
      <button type="button" class="bot-row-open" disabled={!id()} onClick={() => id() && openSession(id()!, { newPane: true })}>
      <span class="agent-st">
        <Show when={st() === "running"} fallback={<span class="sq sq-pending" />}>
          <Tessellate size={8} />
        </Show>
      </span>
      <span class="agent-name">{childName(s()?.info, props.child.name)}</span>
      <Show when={roleLabel(s()?.info.role)}>{(r) => <span class="badge agent-role">{r()}</span>}</Show>
      <span class="agent-doing">{st() === "waiting" ? "Waiting for its turn" : doingNow(id())}</span>
      <span class="agent-time">{doingFor(id())}</span>
      <Icon name="chevronRight" size={12} class="agent-go" />
      </button>
      <Show when={s()?.info}><button type="button" class="icon-btn sm" aria-label={`Stop ${childName(s()?.info, props.child.name)}`} data-tip="Stop" onClick={() => void stopChild(s()!.info)}><Icon name="stop" size={12} /></button></Show>
    </div>
  );
}

// ── bots working for this chat (`message_bot` in the background) ──

/** "@orion" for a bot's conversation (its handle, else its title). */
function botLabel(i: SessionInfo | undefined): string {
  const b = i?.bot_id ? botById(i.bot_id) : undefined;
  return b ? `@${b.handle}` : i?.title?.replace(/^Your chats → /, "") || "A bot";
}

/** Stop a bot's work for this chat: its reply then says it was stopped, and the chat waits for you. */
function stopBot(id: string) {
  void abortSession(id);
}

/** A bot at work for this chat, in the bar: what it does, how long; the row opens its conversation, the square stops it. */
function BotRow(props: { child: ChildRef }) {
  const id = () => props.child.sessionId!;
  const s = () => state.sessions[id()];
  createEffect(() => {
    if (isBusy(s()?.info)) void ensureLoaded(id()).catch(() => {});
  });
  return (
    <div class="agent-row bot-row" data-status="running">
      <button type="button" class="bot-row-open" onClick={() => openSession(id(), { newPane: true })}>
        <span class="agent-st">
          <Tessellate size={8} />
        </span>
        <span class="agent-name">{props.child.name}</span>
        <span class="agent-doing">{doingNow(id())}</span>
        <span class="agent-time">{doingFor(id())}</span>
      </button>
      <button type="button" class="icon-btn sm" aria-label={`Stop ${props.child.name}`} data-tip="Stop" onClick={() => stopBot(id())}>
        <Icon name="stop" size={12} />
      </button>
    </div>
  );
}


/**
 * A `message_bot` call that handed the work over in the background: the bot at work on it (what it is
 * doing, how long, Stop, Open), and once it replied, that it did (the reply itself comes below as a message).
 */
export function BotHandoffCard(props: { session: SessionState; view: ToolView }) {
  const h = createMemo(() => handoffOf(props.view.result?.details));
  return <Show when={h()}>{(x) => <HandoffRow session={props.session} callId={props.view.id} bot={x().bot} dmId={x().sessionId} />}</Show>;
}

function HandoffRow(props: { session: SessionState; callId: string; bot: string; dmId: string }) {
  const dm = () => state.sessions[props.dmId];
  const working = () => {
    const i = dm()?.info;
    return isBusy(i) && !i?.archived && i?.working_for?.call_id === props.callId && i.working_for.session_id === props.session.info.id;
  };
  onMount(() => {
    if (working()) void ensureLoaded(props.dmId).catch(() => {});
    else peekSession(props.dmId);
  });
  createEffect(() => {
    if (working()) void ensureLoaded(props.dmId).catch(() => {});
  });
  const reply = createMemo(() => handoffReply(props.session, props.callId, props.bot, props.dmId));
  const failed = () => !!reply() && NO_BOT_ANSWER.test(reply()!.reply.body);
  const status = () => (working() ? "running" : reply() ? (failed() ? "error" : "ok") : "unknown");
  const now = useClock(working);
  const since = () => dm()?.info.working_for?.since;
  const activity = () => {
    if (working()) return ["Working on it", doingNow(props.dmId)].filter((now) => now !== "Working").join(" · ");
    const r = reply();
    if (!r) return "Handed over · outcome unknown";
    if (failed()) return endedEarly(r.reply.body)?.words ?? "No reply";
    return "Replied";
  };
  return (
    <div class="subagents bot-handoff" role="list" aria-label={`Work handed to ${props.bot}`}>
      <HelperCard name={props.bot} status={status()} elapsed={working() ? since() && Math.max(0, now() - since()!) : msOf(reply()?.reply.took)}
        activity={activity()}
        stop={working() ? () => stopBot(props.dmId) : undefined} open={() => openSession(props.dmId, { newPane: true })} />
    </div>
  );
}

/**
 * A bot's reply to work this chat handed it, as two quiet lines like a helper's report: "@orion replied ·
 * 4 min" and its first words. Tap to read all of it; Open shows the bot's conversation.
 */
export function BotReplyCard(props: { entry: UserEntry; author: string; reply: BotReply }) {
  const [open, setOpen] = createSignal(false);
  const failed = () => NO_BOT_ANSWER.test(props.reply.body);
  const early = createMemo(() => endedEarly(props.reply.body));
  const gist = createMemo(() => gistOf(early()?.words ?? props.reply.body));
  const who = () => {
    const b = botById(props.author);
    return b ? `@${b.handle}` : `@${props.reply.handle}`;
  };
  return (
    <section class="report bot-reply" classList={{ open: open(), failed: failed() }} aria-label={`Reply from ${who()}`} data-seq={props.entry.seq}>
      <button type="button" class="report-head" aria-expanded={open()} onClick={() => setOpen(!open())}>
        <span class="report-line">
          <span class={`sq ${failed() ? "sq-error" : "sq-ok"}`} />
          <span class="report-name">{failed() ? `${who()} didn't reply` : `${who()} replied`}</span>
          <span class="report-meta">{props.reply.took ?? ""}</span>
          <Icon name="chevronDown" size={13} class="chev" />
        </span>
        <Show when={!open() && gist()}>
          <span class="report-gist">{gist()}</span>
        </Show>
      </button>
      <Show when={open()}>
        <div class="report-body">
          <Markdown text={early() ? early()!.notes || early()!.words : props.reply.body} answer />
          <Show when={props.reply.sessionId}>
            <button type="button" class="btn btn-xs btn-ghost report-open" onClick={() => openSession(props.reply.sessionId!, { newPane: true })}>
              Open conversation
              <Icon name="chevronRight" size={12} />
            </button>
          </Show>
        </div>
      </Show>
    </section>
  );
}
