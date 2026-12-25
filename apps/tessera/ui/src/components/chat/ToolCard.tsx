import { For, Show, Suspense, lazy, createContext, createEffect, createMemo, createSignal, useContext, type Component, type ComponentProps, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";
import type { ApprovalRequest } from "../../proto/ApprovalRequest";
import { goesOn, isBusy, plainText, type LiveTool, type SessionState, type ToolResultEntry } from "../../lib/store";
import { argsObject, detailsDiff, detailsExitCode, diffStats, groupSummary, makesNote, NEEDS_GUARD, notRun, prettyArgs, quietTool, toolMeta, toolPresentation, toolSummary } from "../../lib/tools";
import type { StepItem } from "../../lib/transcript";
import { fmtDuration, plural } from "../../lib/util";
import { Icon, Tessellate } from "../icons";
import { CopyButton } from "../primitives";
const Changes = lazy(() => import("./Diff").then((m) => ({ default: m.Changes })));
const ReadView = lazy(() => import("./Diff").then((m) => ({ default: m.ReadView })));
import { Markdown } from "./Markdown";
import { BotHandoffSlot, SubagentCardsSlot, handoffOf, isHelperStart } from "./SubagentGate";
import { useClock } from "../../lib/clock";
import { prefs } from "../../lib/prefs";
import { isBoardTool, isQuestion } from "../../lib/boards";
import { ensureMachines, isMachineTool, machineCall } from "../../lib/machines";
import "../../styles/machines.css";
import { BoardCallCard, showsBoard } from "../board/BoardCard";
import { onDemand } from "../../lib/onDemand";
import { Made, filePart } from "./FileSlot";

import { PartError } from "../PartError";
const recallCard = onDemand(() => import("./RecallCard"), "RecallCard");
export const thinkingPart = onDemand(() => import("./Thinking"));
const commandPart = onDemand(() => import("./Commands"));
const browserPart = onDemand(() => import("./BrowserStep"));
/** Reasoning. What draws it is there with the part that draws a turn's work. */
export function Thought(props: ComponentProps<typeof import("./Thinking")["ThinkingBlock"]>) {
  void thinkingPart.load();
  return <Show when={thinkingPart.get()}>{(part) => <Dynamic component={part().ThinkingBlock} {...props} />}</Show>;
}

/** `refused`: it never ran, because somebody said no or nobody answered. Nothing failed. */
export type ToolStatus = "preparing" | "pending" | "approval" | "running" | "ok" | "error" | "refused" | "unknown" | "stopped";

export interface ToolView {
  id: string;
  name: string;
  /** Parsed object (persisted) or partial JSON string (streaming). */
  args: unknown;
  result?: ToolResultEntry;
  live?: LiveTool;
  /** It is a command that went on in the background after its turn; and does it still? */
  went?: "on" | "over";
  approval?: ApprovalRequest;
  status: ToolStatus;
  inputSize?: string;
}

/** Tool durations observed live or persisted with tool results. */
export const DurationContext = createContext<(callId: string) => number | undefined>(() => undefined);

/** What a call came back with, for the person. */
export const cameBack = (r: ToolResultEntry) => plainText(r.content).replace(NEEDS_GUARD, "Windows hasn’t let AI run programs there yet");

export function toolView(s: SessionState, id: string, name: string, args: unknown, preparing = false): ToolView {
  const result = s.results[id];
  const approval = s.approvals.find((a) => a.call_id === id);
  const details = result?.details as { interrupted?: boolean; stopped?: boolean; status?: string; subagent?: { status?: string }; went_on?: boolean; failed?: boolean } | undefined;
  // Its call is over, the command is not: as long as the server says that it runs.
  const on = goesOn(result), command = on ? s.info.commands?.find((c) => c.call_id === id) : undefined;
  const was = on ? s.background[id] : s.running[id];
  const live = command ? { call_id: id, name, output: was?.output ?? "", startedAt: command.since } : was;
  const status: ToolStatus = preparing
    ? "preparing"
    : on
      ? command?.waits ? "pending" : live ? "running" : "unknown"
    : result
      ? details?.stopped || details?.status === "stopped" || details?.subagent?.status === "stopped"
        ? "stopped"
        : details?.interrupted
          ? "unknown"
          : details?.went_on
            ? details.failed ? "error" : "ok"
          : !result.is_error
            ? "ok"
            : notRun(plainText(result.content))
              ? "refused"
              : "error"
      : approval
        ? "approval"
        : live
          ? "running"
          : isBusy(s.info)
            ? "pending"
            : "unknown";
  return { id, name, args, result, live, went: on ? "on" : details?.went_on ? "over" : undefined, approval, status };
}

const STATUS_LABEL: Record<ToolStatus, string> = {
  preparing: "Preparing",
  pending: "Waiting",
  approval: "Needs approval",
  running: "Running",
  ok: "Done",
  error: "Failed",
  refused: "Not done",
  stopped: "Stopped",
  unknown: "Outcome unknown",
};

/** A tessera: working (the indicator), done (verdigris), failed (terracotta), waiting (hollow). */
export function StatusSquare(props: { status: ToolStatus }) {
  return (
    <Show when={props.status === "running" || props.status === "preparing"} fallback={<span class={`sq sq-${props.status}`} role="img" aria-label={STATUS_LABEL[props.status]} />}>
      <Tessellate size={9} label={STATUS_LABEL[props.status]} />
    </Show>
  );
}

/** Says what a step did in a person's words (an opened turn), in the place of its tool's name and arguments. `why`: behind it, why it didn't. */
export type StepWords = Component<{ view: ToolView; session: SessionState; begun?: boolean; why?: boolean }>;

export function ToolCard(props: { view: ToolView; defaultOpen?: boolean; flat?: boolean; session?: SessionState; ts?: number; words?: StepWords }) {
  // A whiteboard being put up streams in as its card, not as a tool row. One that failed is a step like
  // any other, but a question stays a question, whatever became of it.
  const asks = isQuestion(props.view.name, props.view.args);
  const own = props.session && !props.flat && (asks || !props.view.result?.is_error);
  if (own && (asks || (isBoardTool(props.view.name) && showsBoard(props.view.args))))
    return <BoardCallCard session={props.session!} callId={props.view.id} name={props.view.name} args={props.view.args} preparing={props.view.status === "preparing"} />;
  // So is a note an agent writes (a card with "Open"; no tile pops up).
  if (own && makesNote(props.view.name, props.view.args))
    return <Made card="NoteCallCard" session={props.session!} callId={props.view.id} args={props.view.args} preparing={props.view.status === "preparing"} />;
  // Keep the ordinary tool controls usable while recall's code and styles load.
  if (props.view.name === "recall") {
    const [open, setOpen] = createSignal(!!props.defaultOpen);
    if (!recallCard.error()) void recallCard.load();
    return <>
      <Show when={recallCard.get()} fallback={<GenericToolCard {...props} open={open()} onOpenChange={setOpen} />}>
        {(m) => {
          const Card = m().RecallCard;
          return <Card {...props} open={open()} onOpenChange={setOpen} />;
        }}
      </Show>
      <Show when={!recallCard.get()}>
        <Show when={recallCard.error()} fallback={<p class="tool-note" role="status" aria-busy="true">Loading recall controls…</p>}>
          <PartError error={recallCard.error()} retry={recallCard.retry} />
        </Show>
      </Show>
    </>;
  }
  return <GenericToolCard {...props} />;
}

function GenericToolCard(props: { view: ToolView; defaultOpen?: boolean; flat?: boolean; session?: SessionState; ts?: number; words?: StepWords; open?: boolean; onOpenChange?: (open: boolean) => void }) {
  const v = () => props.view;
  const presentation = createMemo(() => toolPresentation(v().name, v().args));
  const meta = createMemo(() => toolMeta(presentation().kind));
  const isAgent = () => isHelperStart(v().name, v().args);
  const [helperSummary, setHelperSummary] = createSignal("");
  const summary = createMemo(() => isAgent() && props.session ? helperSummary() : toolSummary(v().name, v().args));
  const [localOpen, setLocalOpen] = createSignal(!!props.defaultOpen);
  const open = () => props.open ?? localOpen();
  const setOpen = (value: boolean) => props.onOpenChange ? props.onOpenChange(value) : setLocalOpen(value);
  const diff = createMemo(() => detailsDiff(v().result?.details));
  const stats = createMemo(() => (diff() ? diffStats(diff()!) : null));
  const exit = createMemo(() => v().status === "stopped" ? undefined : detailsExitCode(v().result?.details));
  const rawOutput = createMemo(() => (v().result ? cameBack(v().result!) : v().live?.output ?? ""));
  // A call on one of the user's machines: the machine's name where the tool's would be.
  const machine = createMemo(() => (isMachineTool(v().name) ? machineCall(v().args) : null));
  if (isMachineTool(props.view.name)) ensureMachines();
  const isShell = () => meta().icon === "terminal" || machine()?.action === "run";
  const command = createMemo(() => {
    const o = argsObject(presentation().args);
    const c = o?.command ?? o?.cmd;
    return typeof c === "string" ? c : undefined;
  });
  // What it printed, its stop and its menu: Commands.tsx.
  const hasMenu = () => isShell() || /^(read|write|edit)$/.test(presentation().kind);
  createEffect(() => { if (hasMenu() || v().live) void commandPart.load(); });

  const durationOf = useContext(DurationContext);
  const now = useClock(() => v().status === "running");
  const elapsed = () => (v().live ? Math.max(0, now() - v().live!.startedAt) : 0);
  const done = () => v().went ? (v().result!.details as { duration_ms?: number }).duration_ms : durationOf(v().id);
  /** The step's words already say all its arguments do. */
  const told = () => !!props.words && /^(read|grep|glob|LS|job|web_search|web_fetch|skill|docs|share_file|browser)$/.test(presentation().kind);
  /** An edit that worked: its changes are its result, not the sentence that comes with them. */
  const changed = () => !!props.words && !!(diff() || same()) && v().status === "ok";
  /** The file was like that already: said here for a person, what the agent was told is under Details. */
  const same = () => (v().result?.details as { unchanged?: unknown } | undefined)?.unchanged === true;
  /** What an edit that changed nothing was about: the lines it was to replace, and with what. */
  const wanted = createMemo(() => props.words && v().result && !diff() ? wantedLines(presentation()) : "");
  /** Why it didn't work comes first. What was called is under Details. */
  const failed = () => !!props.words && v().status === "error";
  /** (An older server doesn't say how one ended.) */
  const inBackground = () => !v().went && (v().result?.details as { background?: unknown } | undefined)?.background === true;
  /** The last lines it printed stand under its row: while it runs, and afterwards where all work is open. */
  const showTail = () => !open() && !isAgent() && (v().status === "running" ? !!v().live?.output : isShell() && prefs.work === "open");

  // The agent works in background tabs: its step shows a small picture of
  // the page, and the latest one lets you watch it live (BrowserStep.tsx).
  const browser = () => /^browser$/i.test(v().name);
  createEffect(() => { if (browser()) void browserPart.load(); });

  const Meta = () => (
    <span class="tool-meta">
      <Show when={stats()}>
        <span class="diffstat">
          <Show when={stats()!.add || !stats()!.del}><span class="add">+{stats()!.add}</span></Show>
          <Show when={stats()!.del}><span class="del">−{stats()!.del}</span></Show>
        </span>
      </Show>
      {/* (A step's own line says it.) */}
      <Show when={!props.words && exit() !== undefined && exit() !== 0}>
        <span class="badge badge-err">exit {exit()}</span>
      </Show>
      <Show when={v().status === "approval" && !props.session?.approvals.some((a) => a.call_id === v().id)}>
        <span class="badge badge-warn">needs approval</span>
      </Show>
      <Show when={v().status === "running" && elapsed() >= 1000}>
        <span class="tool-time live">{fmtDuration(elapsed())}<Show when={v().went}><span class="tool-went"> in the background</span></Show></span>
      </Show>
      {/* Started, and running on: the time its call took is not the time it takes. */}
      <Show when={props.words && inBackground()}><span class="tool-time">background</span></Show>
      <Show when={(v().status === "ok" || v().status === "error") && done() !== undefined && done()! >= 1000 && !(props.words && inBackground())}>
        <span class="tool-time">{fmtDuration(done()!)}</span>
      </Show>
    </span>
  );

  const Result = () => (
    <Section title={v().status === "error" ? "Error" : "Output"} copy={rawOutput}>
      <ResultText text={rawOutput()} error={v().status === "error"} />
      <Show when={v().result!.artifact}>
        <div class="tool-note">Output truncated · full output id {v().result!.artifact}</div>
      </Show>
    </Section>
  );

  return (
    <div class="tool" data-status={v().status} classList={{ open: open(), flat: !!props.flat, "tool-browser": browser(), "tool-helpers": isAgent() }}>
      <div class="tool-row">
      <button type="button" class="tool-head" aria-expanded={open()} onClick={() => setOpen(!open())}>
        <Show when={!props.words} fallback={<Dynamic component={props.words} view={v()} session={props.session!} begun={helperSummary().startsWith("Started")} />}>
        <span class="tool-st">
          <StatusSquare status={v().status} />
        </span>
        <Show
          when={browser()}
          fallback={
            <Show when={machine()?.machine} fallback={<span class="tool-name">{presentation().kind || "tool"}</span>}>
              <span class="tool-name tool-machine" title={`On your machine ${machine()!.machine}`}>
                <Icon name="laptop" size={12} />
                {machine()!.machine}
              </span>
            </Show>
          }
        >
          <span class="tool-name tool-name-icon" aria-label="browser" data-tip="The browser">
            <Icon name="globe" size={13} />
          </span>
        </Show>
        <span class="tool-sum" title={machine()?.machine ? `On ${machine()!.machine}: ${machine()!.text}` : summary()}>
          {(machine()?.machine ? machine()!.text : summary()) || (v().status === "preparing" ? (v().inputSize ?? "preparing…") : "")}
        </span>
        </Show>
        <Meta />
        <Icon name="chevronDown" size={13} class="chev" />
      </button>
      <Show when={props.session && browser() && browserPart.get()}>
        {(part) => <Dynamic component={part().BrowserStep} session={props.session!} view={v()} open={open()} toggle={() => setOpen(!open())} />}
      </Show>
      <Show when={/^note$/i.test(v().name) && !!v().result && !v().result!.is_error}>
        <OpenNote details={v().result!.details} />
      </Show>
      <Show when={props.session && hasMenu() && commandPart.get()}>
        {(part) => <Dynamic component={part().StepTools} session={props.session!} view={v()} command={command()} ran={v().status === "pending" || elapsed() >= 1000} />}
      </Show>
      </div>
      {/* Work handed to a bot in the background: the bot at work on it, Stop and Open. */}
      <Show when={props.session && v().name === "message_bot" && handoffOf(v().result?.details)}>
        <BotHandoffSlot session={props.session!} view={v()} />
      </Show>

      <Show when={isAgent() && props.session}>
        <SubagentCardsSlot session={props.session!} view={v()} ts={props.ts} onSummary={setHelperSummary} />
      </Show>

      <Show when={showTail() && commandPart.get()}>{(part) => <Dynamic component={part().Tail} view={v()} />}</Show>

      <Show when={open()}>
        <div class="tool-body">
          <Show when={props.words && /^(error|refused)$/.test(v().status)}><Dynamic component={props.words} view={v()} session={props.session!} why /></Show>
          <Show when={isShell() && commandPart.get()} fallback={
            <Show when={(!diff() || !v().result) && !told() && !failed() && !wanted()}>
              <Section title="Input" copy={() => prettyArgs(presentation().args)}>
                <pre class="tool-pre asked">{prettyArgs(presentation().args)}</pre>
              </Section>
            </Show>
          }>
            {(part) => <Dynamic component={part().CommandBody} view={v()} command={command()} ms={done()} words={!!props.words} />}
          </Show>
          <Show when={diff()}>
            <Suspense fallback={<pre class="tool-output">{diff()}</pre>}><Changes diff={diff()!} view={v()} session={props.session} /></Suspense>
          </Show>
          <Show when={!isShell() && v().live && commandPart.get()}>{(part) => <Dynamic component={part().Live} text={v().live!.output} words={!!props.words} />}</Show>
          <Show when={props.words && same()}><p class="tool-note">The file was like this already.</p></Show>
          <Show when={v().result && !isShell() && v().status !== "refused" && !changed() && (!diff() || rawOutput().length < 400)}>
            <Show when={presentation().kind === "read" && v().status === "ok"} fallback={<Result />}>
              <Suspense><ReadView text={rawOutput()} args={argsObject(presentation().args)} session={props.session} fallback={<Result />} /></Suspense>
            </Show>
          </Show>
          <Show when={wanted()}>
            <Suspense fallback={<pre class="tool-output">{wanted()}</pre>}><Changes diff={wanted()} view={v()} session={props.session} wanted /></Suspense>
          </Show>
          <Show when={browser() && browserPart.get()}>{(part) => <Dynamic component={part().BrowserShot} view={v()} />}</Show>
          <Show when={v().result?.content.some((c) => c.type === "image")}>
            <div class="tool-images">
              <For each={v().result!.content.filter((c) => c.type === "image")}>
                {(img) => img.type === "image" && <img src={`data:${img.mime};base64,${img.data}`} alt="Tool output image" decoding="async" />}
              </For>
            </div>
          </Show>
          {/* Exactly what was called and what came back, for who asks. */}
          <details class="tool-audit">
            <summary>Details<Icon name="chevronDown" size={13} class="chev" /></summary>
            <Section title={exit() === undefined ? v().name : `${v().name} · exit ${exit()}`} copy={() => prettyArgs(v().args)}><pre class="tool-pre">{prettyArgs(v().args)}</pre></Section>
            <Show when={v().went || changed() || v().status === "refused"}><Section title="Raw result"><pre class="tool-pre">{rawOutput()}</pre></Section></Show>
          </details>
        </div>
      </Show>
    </div>
  );
}

/** An edit's replacements as the lines they take out and put in; empty for one that names lines by number. */
function wantedLines({ kind, args }: { kind: string; args: unknown }): string {
  const o = kind === "edit" ? argsObject(args) : undefined;
  const all = (Array.isArray(o?.replace) ? o.replace : Array.isArray(o?.edits) ? o.edits : [o]) as (Record<string, unknown> | undefined)[];
  const lines = (mark: string, text: unknown) => typeof text === "string" && text ? text.replace(/\n$/, "").split("\n").map((l) => mark + l) : [];
  return all.flatMap((r) => [...lines("-", r?.old ?? r?.old_string), ...lines("+", r?.new ?? r?.new_string)]).join("\n");
}

export function ResultText(props: { text: string; error: boolean }) {
  const LIMIT = 6000;
  const [all, setAll] = createSignal(false);
  const shown = () => (all() || props.text.length <= LIMIT ? props.text : props.text.slice(0, LIMIT));
  return (
    <>
      <pre class="tool-pre" classList={{ err: props.error }}>
        {shown() || "(no output)"}
      </pre>
      <Show when={!all() && props.text.length > LIMIT}>
        <button type="button" class="link-btn" onClick={() => setAll(true)}>
          Show all ({Math.round(props.text.length / 1000)}k characters)
        </button>
      </Show>
    </>
  );
}

export function Section(props: { title: string; bad?: string; copy?: () => string; children: JSX.Element }) {
  return (
    <div class="tool-sec">
      <div class="tool-sec-head">
        <span>{props.title}<Show when={props.bad}> · <span class="tool-bad">{props.bad}</span></Show></span>
        <Show when={props.copy}>
          <CopyButton text={props.copy!} label={`Copy ${props.title.toLowerCase()}`} size={13} class="sm" />
        </Show>
      </div>
      {props.children}
    </div>
  );
}

/** A finished run of steps outside a folded turn (a channel, a turn that is only its steps) as one line. */
export function StepsGroup(props: { items: StepItem[]; tools: string[]; session: SessionState }) {
  const [open, setOpen] = createSignal(prefs.work === "open");
  const durationOf = useContext(DurationContext);
  const visible = createMemo(() => props.items.filter((it) => it.k !== "tool" || !quietTool(it.call.name, it.call.arguments, props.session.results[it.call.id])));
  const names = () => visible().filter((it) => it.k === "tool").map((it) => it.call.name);
  const statuses = createMemo(() =>
    visible().map((it) => (it.k === "tool" ? toolView(props.session, it.call.id, it.call.name, it.call.arguments).status : it.k === "thinking" ? "think" : "text")),
  );
  const failed = createMemo(() => statuses().filter((s) => s === "error").length);
  const browsed = createMemo(() => names().some((name) => /^browser$/i.test(name)));
  createEffect(() => { if (browsed()) void browserPart.load(); });
  const total = createMemo(() => {
    let ms = 0;
    let known = false;
    for (const it of visible()) {
      if (it.k === "tool") {
        const d = durationOf(it.call.id);
        if (d !== undefined) {
          ms += d;
          known = true;
        }
      } else if (it.k === "thinking") {
        const t = props.session.thinkMs[it.entry.seq];
        if (t) {
          ms += t;
          known = true;
        }
      }
    }
    return known ? ms : undefined;
  });
  const n = () => names().length;
  return (
    <div class="steps" classList={{ open: open() }}>
      <div class="steps-row">
      <button type="button" class="steps-head" aria-expanded={open()} onClick={() => setOpen(!open())}>
        <span class="steps-strip" aria-hidden="true">
          <For each={statuses().slice(0, 24)}>{(st) => <i class={`sq sq-${st}`} />}</For>
        </span>
        <span class="steps-sum">
          {/* Steps are the plan's; what the agent calls are actions. */}
          {n() ? plural(n(), "action", "actions") : "Updated the plan"}
          <Show when={total() !== undefined && total()! >= 1000}>
            <span class="steps-time"> · {fmtDuration(total()!)}</span>
          </Show>
          {/* (Quiet: it went on and answered. Which one, and why, stands inside.) */}
          <Show when={failed() > 0}><span class="steps-time"> · {failed()} failed</span></Show>
        </span>
        <span class="steps-detail">{groupSummary(names())}</span>
        <Icon name="chevronDown" size={13} class="chev" />
      </button>
      {/* Folded browsing keeps its latest picture and Watch in view. */}
      <Show when={!open() && browsed() && browserPart.get()}>
        {(part) => <Dynamic component={part().BrowserRun} session={props.session} items={props.items} open={() => setOpen(true)} />}
      </Show>
      </div>
      <Show when={open()}>
        <ol class="timeline">
          <For each={props.items}>
            {(it) => (
              <li class="tl-item" data-key={it.key}>
                {it.k === "thinking" ? (
                  <Thought text={it.text} ms={props.session.thinkMs[it.entry.seq]} />
                ) : it.k === "narr" ? (
                  <div class="msg-assistant narr">
                    <Markdown text={it.text} />
                  </div>
                ) : (
                  <ToolCard view={toolView(props.session, it.call.id, it.call.name, it.call.arguments)} flat session={props.session} ts={it.entry.ts} />
                )}
              </li>
            )}
          </For>
        </ol>
      </Show>
    </div>
  );
}

/** "Open" on a step that changed a note (NoteCard.tsx). */
function OpenNote(props: { details: unknown }) {
  void filePart.load();
  return <Show when={filePart.get()}>{(part) => <Dynamic component={part().NoteOpenButton} details={props.details} />}</Show>;
}
