// A command while it runs, in its turn or on in the background after it: its stop, the menu of its row, what it has
// printed, and the line of a turn that is over while something of it goes on. The server says which ones run
// (`SessionInfo.commands`, crates/core/src/engine/command_steps.rs) and keeps with the step how one ended.
import { Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { inBackground, lasts, waitOf, type ChatState } from "../../lib/chatState";
import { bothEnds, commandOutput } from "../../lib/commandOutput";
import { Follow } from "../../lib/follow";
import { callArgs } from "../../lib/liveToolLabel";
import { api, isBusy, state, type SessionState } from "../../lib/store";
import { saysState } from "../../lib/told";
import { stepWords } from "../../lib/stepWords";
import { argsObject, detailsExitCode, prettyArgs, toolPresentation } from "../../lib/tools";
import type { FoldItem } from "../../lib/transcript";
import { stepOpen, toastError } from "../../lib/ui";
import { copyText, fmtDuration, plural } from "../../lib/util";
import { Icon } from "../icons";
import { usePane } from "../PaneContext";
import { longPress, openMenu, type MenuItem } from "../primitives";
import { openFileMenu } from "../files/fileMenu";
import { stepFile } from "./Diff";
import { childSessions } from "./SubagentGate";
import { Section, cameBack, type ToolView } from "./ToolCard";
import "../../styles/commands.css";

/** Can the command of this call be stopped alone? Of those Claude Code runs itself the server says which. */
export function stoppable(s: SessionState, id: string): boolean {
  const { info } = s, live = s.running[id];
  if (!state.server?.commands) return false;
  if (info.commands?.some((c) => c.call_id === id) || info.stoppable?.includes(id)) return true;
  if (!live) return false;
  const { kind } = toolPresentation(live.name, undefined);
  // (Claude Code writes its own "Bash".)
  return /(^|__)bash(_readonly)?$/.test(live.name) || (kind === "machines" && argsObject(callArgs(s, id))?.action === "run");
}

/** Ends one command: the agent goes on without it. */
export function StopOne(props: { session: SessionState; call: string; what: string }) {
  const [asked, ask] = createSignal(false);
  const stop = () => {
    ask(true);
    // (Until its step says that it has ended.)
    api.stopCommand(props.session.info.id, props.call).catch((e) => { ask(false); toastError(e, "Couldn’t stop it"); });
  };
  return <button type="button" class="icon-btn sm stop-one" aria-label={`Stop ${props.what}`} data-tip="Stop this command" disabled={asked()} onClick={stop}><Icon name="stop" size={12} /></button>;
}

/** What one can do with the step whose row this stands in, or with its file: the stop at its end, and all of it in the row's menu. */
export function StepTools(props: { session: SessionState; view: ToolView; command?: string; ran: boolean }) {
  let at!: HTMLSpanElement;
  const call = () => props.view.id, can = () => stoppable(props.session, call());
  const what = () => { const w = stepWords(props.view.name, props.view.args, true); return [w.verb, w.what].filter(Boolean).join(" "); };
  const menu = (x: number, y: number) => {
    const file = stepFile(props.view, props.session), items: MenuItem[] = [];
    if (file !== undefined) return file && openFileMenu({ x, y }, file), !!file;
    if (can()) items.push({ label: "Stop this command", icon: "stop", onSelect: () => void api.stopCommand(props.session.info.id, call()).catch(toastError) });
    if (props.command) items.push({ label: "Copy command", icon: "copy", onSelect: () => void copyText(props.command!) });
    const output = outputOf(props.view);
    if (output) items.push({ label: "Copy output", icon: "copy", onSelect: () => void copyText(output) });
    if (items.length) openMenu({ x, y }, items);
    return !!items.length;
  };
  onMount(() => {
    const row = at.parentElement!, press = longPress(menu);
    const right = (e: MouseEvent) => { if (menu(e.clientX, e.clientY)) e.preventDefault(); };
    const on = [["contextmenu", right], ["pointerdown", press.onPointerDown], ["pointermove", press.onPointerMove], ["pointerup", press.onPointerUp], ["pointercancel", press.onPointerCancel]] as [string, EventListener][];
    for (const [name, f] of on) row.addEventListener(name, f);
    onCleanup(() => { for (const [name, f] of on) row.removeEventListener(name, f); });
  });
  return <span ref={at} class="step-tools"><Show when={props.ran && can()}><StopOne session={props.session} call={call()} what={what()} /></Show></span>;
}

/**
 * Output that follows its own tail. New output is added to the text node, in place of its last line where that is
 * written anew (no rebuilding the whole text per chunk), and the scroll to the end happens
 * when the text's box has grown, after layout: never a forced layout. The
 * reader scrolling inside it stops that (lib/follow.ts).
 */
function LiveOutput(props: { text: string; class?: string }) {
  let el!: HTMLPreElement;
  let body!: HTMLSpanElement;
  const node = document.createTextNode(" ");
  let shown = " ";
  createEffect(() => {
    const t = props.text || " ", keep = t.startsWith(shown) ? shown.length : shown.lastIndexOf("\n") + 1;
    if (shown !== " " && t.startsWith(shown.slice(0, keep))) node.replaceData(keep, shown.length - keep, t.slice(keep));
    else if (t !== shown) node.data = t;
    shown = t;
  });
  onMount(() => {
    // Follows its end until the reader scrolls inside it; back at its end, it follows again.
    const follow = new Follow(el);
    const ro = new ResizeObserver(() => follow.stick());
    ro.observe(body);
    onCleanup(() => {
      ro.disconnect();
      follow.dispose();
    });
  });
  return (
    <pre ref={el} class={"tool-live" + (props.class ? " " + props.class : "")}>
      <span ref={body} class="tool-live-text">
        {node}
      </span>
    </pre>
  );
}

/** The last `lines` lines of `s` (without its final line break), found from the end. */
function tail(s: string, lines: number): string {
  const end = s.endsWith("\n") ? s.length - 1 : s.length;
  let start = end;
  for (let k = 0; k < lines; k++) {
    const nl = start > 0 ? s.lastIndexOf("\n", start - 1) : -1;
    if (nl < 0) return s.slice(0, end);
    start = nl;
  }
  return s.slice(start + 1, end);
}
/** The last lines of a command, under its row. */
export function Tail(props: { view: ToolView }) {
  const text = createMemo(() => printed(props.view) ? tail(outputOf(props.view), 6) : "");
  return <Show when={text()}><LiveOutput text={text()} class="tail" /></Show>;
}
/** What a step that is no command has said so far. */
export const Live = (props: { text: string; words: boolean }) => (
  <Show when={!props.words || props.text} fallback={<div class="tool-note">No output yet</div>}>
    <Section title="Output · live"><LiveOutput text={props.text} /></Section>
  </Show>
);

/** What a command has printed until now, or did before it was over. */
const outputOf = (v: ToolView) => v.live?.output || (v.result ? commandOutput(cameBack(v.result), v.result.details) : "");
/** (One that never ran has a result all the same: why. So has one a restart cut off: what its agent should look at.) */
const printed = (v: ToolView) => v.status === "running" || (!!v.result && v.status !== "refused" && v.status !== "pending" && (v.result.details as { started?: unknown } | undefined)?.started === undefined);

/** What came back, as a step shows it: a long answer from its beginning, until one asks for what there is of it. What was watched here until
 *  its end (`live`) stays the same text, in its place: what is marked in it stays marked. */
export function ResultText(props: { view: ToolView; text: string; error?: boolean; live?: boolean }) {
  const LIMIT = 6000;
  const [all, setAll] = createSignal(false);
  const text = () => bothEnds(props.text);
  return (
    <>
      <Show when={props.live && props.text} fallback={<>
        <pre class="tool-pre" classList={{ err: props.error }}>
          {(all() ? text() : text().slice(0, LIMIT)) || "(no output)"}
        </pre>
        <Show when={!all() && text().length > LIMIT}>
          <button type="button" class="link-btn" onClick={() => setAll(true)}>
            Show {/\n\[… [^\n]+ left out …]\n/.test(text()) ? "start and end" : "all"} ({Math.round(text().length / 1000)}k characters)
          </button>
        </Show>
      </>}><LiveOutput text={props.text} /></Show>
      <Show when={props.view.result?.artifact}><div class="tool-note">Output truncated · full output id {props.view.result!.artifact}</div></Show>
    </>
  );
}

/** What a command's step has behind its line: what was run and what it printed, while it runs and afterwards. */
export function CommandBody(props: { view: ToolView; command?: string; ms?: number; words: boolean }) {
  const v = () => props.view, output = createMemo(() => outputOf(v()));
  const runs = () => v().status === "running";
  const watched = createMemo<boolean>((was) => was || runs(), false);
  // To the tenth of a second as long as that says something.
  const time = () => props.ms === undefined ? "" : props.ms < 10_000 ? `${(props.ms / 1000).toFixed(1)}s` : fmtDuration(props.ms);
  const exit = () => (v().status !== "stopped" && detailsExitCode(v().result?.details)) || 0;
  return <>
    <Show when={props.command} fallback={<Section title="Input" copy={() => prettyArgs(v().args)}><pre class="tool-pre asked">{prettyArgs(v().args)}</pre></Section>}>
      <Section title="Command" copy={() => props.command!}><pre class="tool-pre cmd asked"><span class="prompt">$ </span>{props.command}</pre></Section>
    </Show>
    <Show when={runs() ? output() || !props.words : printed(v())} fallback={
      // (What Claude Code runs in the background it alone reads.)
      <Show when={runs() && !(v().went && v().name === "Bash")}><div class="tool-note">No output yet</div></Show>}>
      <Section title={["Output", runs() ? "live" : time()].filter(Boolean).join(" · ")} bad={exit() ? `exit ${exit()}` : ""} copy={output}>
        <ResultText view={v()} text={output()} live={watched()} />
      </Section>
    </Show>
  </>;
}

/** Exactly what was called and what came back (`text`), for who asks. That is told again where the step shows it otherwise (`raw`), and of a
 *  command (`ran`) not all that its agent read. */
export function Audit(props: { view: ToolView; session?: SessionState; text: string; exit?: number; raw: boolean; ran: boolean }) {
  const v = () => props.view;
  const [open, setOpen] = stepOpen(props.session, () => v().id && `${v().id} details`);
  return (
    <details class="tool-audit" open={open()} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Details<Icon name="chevronDown" size={13} class="chev" /></summary>
      <Section title={props.exit === undefined ? v().name : `${v().name} · exit ${props.exit}`} copy={() => prettyArgs(v().args)}><pre class="tool-pre">{prettyArgs(v().args)}</pre></Section>
      <Show when={v().went || props.raw || v().status === "refused" || props.ran && (v().status === "stopped" || / omitted …]\n/.test(props.text))}><Section title="Raw result"><pre class="tool-pre">{props.text}</pre></Section></Show>
    </details>
  );
}

/** What of a turn goes on although its agent is done, if anything does: its helpers, else its commands. */
export interface GoesOn extends ChatState {
  /** The one command it is. */
  call?: string;
}
export function goesOnAfter(fold: FoldItem, s: SessionState): GoesOn | undefined {
  const { info } = s, helpers = childSessions(info.id).filter((i) => i.parent_call);
  const works = helpers.some((i) => isBusy(i) && !i.archived);
  if (!info.commands?.length && !works) return;
  const calls = new Set(fold.body.flatMap((it) => it.k === "steps" ? it.items : [it]).flatMap((it) => it.k === "tool" ? [it.call.id] : []));
  const mine = helpers.filter((i) => calls.has(i.parent_call!)), busy = mine.filter((i) => isBusy(i) && !i.archived), at = busy.filter((i) => !i.helper_queued).length;
  if (busy.length) {
    // (The chat's own words, where it waits for just these.)
    const wait = waitOf(info, 0), all = plural(mine.length, "helper", "helpers");
    return { kind: at ? "working" : "waiting", words: wait?.helpers ? wait.words : at === mine.length ? `${all} working` : at ? `${at} of ${all} working` : `${all} waiting`,
      since: (wait?.helpers && info.now?.step_since) || Math.min(...busy.map((i) => i.created_at)) };
  }
  const commands = info.commands?.filter((c) => calls.has(c.call_id));
  const on = inBackground({ commands });
  return on && { ...on, call: commands!.length === 1 ? commands![0].call_id : undefined };
}

/** The words of that line: "Build the planner · 48s in the background". */
export function Goes(props: { of: GoesOn }) {
  let el!: HTMLSpanElement;
  const pane = usePane();
  onMount(() => createEffect(() => saysState(pane.paneId, "turn", el)));
  return <>
    <span ref={el} class="turn-fold-sum turn-fold-now" title={props.of.words}>{props.of.words}</span>
    <Show when={lasts(props.of)}>{(t) => <span class="turn-time">{t()}</span>}</Show>
    <Show when={props.of.more}><span class="turn-more">{props.of.more}</span></Show>
  </>;
}
