import { For, Index, Match, Show, Suspense, Switch, createEffect, createMemo, createSignal, lazy, untrack, useContext } from "solid-js";
import { unwrap } from "solid-js/store";
import { checkResult } from "../../lib/goal";
import { earlierTasks, planTrail, type TrailSources, type TrailStep } from "../../lib/planTrail";
import { WorkList, type Detail } from "../../lib/workPage";
import { jobName, turnSince } from "../../lib/liveToolLabel";
import { planWords } from "../../lib/turnState";
import { whyNot } from "../../lib/stepWhy";
import { headline, plainWords, stepWords } from "../../lib/stepWords";
import { argsObject, detailsExitCode, notRun, toolPresentation } from "../../lib/tools";
import { chatReading } from "../../lib/ui";
import { second } from "../../lib/sharedClock";
import { fmtDuration } from "../../lib/util";
import { Icon, Tessellate } from "../icons";
import { Goes, StopOne, stoppable, type GoesOn } from "./Commands";
import { Action, Help } from "./LiveNotes";
import { DurationContext, thinkingPart, type ToolView } from "./ToolCard";
import { TurnLine, type WorkProps } from "./TurnFold";
import "../../styles/goal.css";

const GoalView = lazy(() => import("./GoalView"));

const labels: Record<string, string> = { pending: "Not started", in_progress: "In progress", done: "Done", skipped: "Skipped", blocked: "Stopped", met: "Passed", unmet: "Failed", unchecked: "Not checked yet", unverifiable: "Could not be checked", paused: "Paused" };
export function Mark(props: { status: string }) {
  return <span class="plan-mark" role="img" aria-label={labels[props.status]} data-state={props.status}>
    <Switch fallback={<i />}>
      <Match when={/^(done|met)$/.test(props.status)}><Icon name="check" size={14} /></Match>
      <Match when={/^(blocked|unmet)$/.test(props.status)}><Icon name="x" size={14} /></Match>
      <Match when={props.status === "skipped"}><Icon name="minus" size={14} /></Match>
      <Match when={props.status === "unverifiable"}>?</Match>
    </Switch>
  </span>;
}

/** How a step ended when it did not simply work: no result says so, or that it isn't known (a restart in the middle of it). */
const ENDED: Partial<Record<ToolView["status"], string>> = { error: "failed", stopped: "stopped", unknown: "outcome unknown" };

/** The words of one step in opened work, where a tool's name and arguments would be. `begun`: the helpers it starts stand under it. */
export function StepLine(props: { view: ToolView; session: WorkProps["session"]; begun?: boolean; why?: boolean }) {
  if (props.why) return <Show when={whyNot(props.view, props.session)}>{(why) => <p class="step-why">{why()}</p>}</Show>;
  const at = () => props.view.status;
  const working = () => /^(running|preparing|pending|approval)$/.test(at());
  const said = () => props.view.result?.content.find(p => p.type === "text")?.text;
  const details = () => props.view.result?.details as { not_run?: boolean; by?: string; duration_ms?: number; started?: boolean | null; waits?: boolean } | undefined;
  const durationOf = useContext(DurationContext);
  // The step before it ended for the reader's message, so this one never began.
  const unrun = () => details()?.not_run || details()?.started === false ? "not run" : at() === "refused" ? notRun(said() ?? "") : undefined;
  // "Couldn't edit a.ts", not "Edited a.ts failed": what did not work out was not done.
  const words = createMemo(() => stepWords(props.view.name, props.view.args, (working() && !props.begun) || !!unrun() || !!ENDED[at()], id => jobName(props.session, id), said(), at() === "error" && !unrun()));
  /** A file is told by its name, and pointed at by where it is. */
  const whole = () => { const { what } = words(), path = argsObject(toolPresentation(props.view.name, props.view.args).args)?.path; return typeof path === "string" && path.endsWith(what) ? path : what; };
  const ended = () => {
    const code = at() === "error" && detailsExitCode(details());
    if (unrun() || words().verb.startsWith("Couldn’t")) return unrun();
    if (at() === "pending" && props.view.went) return "waiting for its turn";
    // (An older server didn't keep how it ended.)
    if (at() === "unknown" && props.view.went) return "went on in the background";
    // A restart came while it ran (engine/restart.rs). What it waited for goes on below.
    if (at() === "unknown" && details()?.started !== undefined) return details()!.waits ? undefined : "cut off by a restart";
    if (at() !== "stopped") return code ? `exit ${code}` : ENDED[at()];
    const ms = (props.view.went ? details()?.duration_ms : durationOf(props.view.id)) ?? 0;
    return details()?.by === "restart" ? "cut off by a restart" : ms >= 1000 ? `stopped after ${fmtDuration(ms)}` : ENDED.stopped;
  };
  return <>
    <span class="step-icon">
      <Show when={at() === "running" || at() === "preparing"} fallback={<Icon name={at() === "approval" ? "shield" : words().icon} size={14} />}><Tessellate size={9} /></Show>
    </span>
    <span class="step-words" title={[words().verb, whole()].filter(Boolean).join(" ")}>
      <Show when={words().verb}><span class="step-verb">{words().verb}{words().what ? " " : ""}</span></Show>
      <span classList={{ "step-code": words().code }}>{words().what}</span>
      <Show when={words().where}><span class="step-verb"> on {words().where}</span></Show>
    </span>
    <Show when={ended()}><span class={at() === "error" ? "step-failed" : "step-verb step-ended"}>{ended()}</span></Show>
  </>;
}

/** The rows of a turn's work that are no step of it. */
export function WorkDetail(props: { detail?: Detail; writing: boolean } & Pick<WorkProps, "session" | "activity" | "foreground">) {
  // A row leaves the page with its detail: until it has, it keeps what it said.
  const now = createMemo<Detail>(was => props.detail ?? was, untrack(() => props.detail)!);
  // At work without a step so far: said where the next words will come, and nothing to open.
  if ("now" in untrack(now)) return <Show when={!props.writing}>
    <div class="item turn-fold live"><TurnLine open={false}><Action activity={props.activity} since={turnSince(props.session)} foreground={props.foreground} /></TurnLine><Help session={props.session} activity={props.activity} /></div>
  </Show>;
  const rest = () => now() as Exclude<Detail, { now: true }>;
  const more = "more" in untrack(rest);
  const label = () => {
    const r = rest(), [n, where] = "more" in r ? [r.more, "more"] : [r.earlier, "earlier"];
    return `Show ${r.next < n ? `${r.next} of ${n}` : n} ${where}`;
  };
  const show = (e: { currentTarget: HTMLElement }) => {
    // The keyboard goes on at the first of the rows that come in: this line goes away, or moves on.
    const above = e.currentTarget.matches(":focus-visible") && e.currentTarget.closest(".item")!.previousElementSibling;
    rest().show();
    if (above) requestAnimationFrame(() => {
      let row = above.nextElementSibling;
      while (row && !row.querySelector("button")) row = row.nextElementSibling;
      row?.querySelector("button")!.focus({ preventScroll: true });
    });
  };
  return <div class="item work-earlier" classList={{ "work-more": more }}>
    <button type="button" aria-expanded={false} onClick={show}>
      {label()}<Icon name="chevronDown" size={13} class="chev" />
    </button>
  </div>;
}

/** The step at hand is where a turn that is over paused. */
const markOf = (step: TrailStep, live: boolean) => !live && step.status === "in_progress" ? "paused" : step.status;

/** One step of an opened plan: its name, and all of its words for who asks. */
function PlanStep(props: { step: TrailStep; live: boolean; open: boolean; toggle: () => void }) {
  const name = createMemo(() => headline(props.step.text));
  const more = () => name() !== plainWords(props.step.text);
  const active = () => props.live && props.step.status === "in_progress";
  const time = () => {
    const { start, end, status } = props.step;
    if (status === "in_progress" || status === "pending") return "";
    return start != null && end != null && end - start >= 1000 ? fmtDuration(end - start) : "";
  };
  const line = () => <>
    <Mark status={markOf(props.step, props.live)} />
    <span class="step-name">{name()}</span>
    <span class="step-time">{time()}</span>
  </>;
  return <li class="plan-stop" data-state={props.step.status} classList={{ active: active() }} aria-current={active() ? "step" : undefined}>
    <Show when={more()} fallback={<div class="plan-step">{line()}</div>}>
      <button type="button" class="plan-step" aria-expanded={props.open} onClick={props.toggle}>{line()}</button>
    </Show>
    <Show when={props.open && more()}><p class="step-text">{props.step.text}</p></Show>
  </li>;
}

export function Work(props: WorkProps & { on?: GoesOn }) {
  // Have the checks ready before the reader opens the plan: arriving after the opening, they
  // would grow the page once the opened line's anchor is spent, and the end would pull it away.
  createEffect(() => { if (props.goal) void GoalView.preload(); });
  // So for what draws a thought: getting its row a moment later it would move what was pressed.
  void thinkingPart.load();
  const live = () => !!props.fold.live;
  // The clock reads this outside a render. Own the computation here, not in a JSX getter.
  const activity = createMemo(() => live() ? props.activity : undefined);
  // Claude Code names a task only in the result of the call that made it, and a task made in an
  // earlier turn only there: looked up when a call needs it, never for a chat without such calls.
  let known: { from: number; n: number; version: number; tasks: Map<string, string> } | undefined;
  const sources: TrailSources = {
    result: id => props.session.results[id],
    waited: id => (props.session.results[id]?.details as { waited_ms?: number } | undefined)?.waited_ms,
    subject: id => {
      const s = props.session, from = props.fold.from, n = s.entries.length, version = s.entriesVersion;
      if (!known || known.from !== from || known.n !== n || known.version !== version) known = { from, n, version, tasks: earlierTasks(unwrap(s.entries), from, sources.result) };
      return known.tasks.get(id);
    },
  };
  const trail = createMemo(() => planTrail(props.fold, props.goal?.steps, sources));
  const steps = () => trail().steps;
  const goal = () => props.goal?.goal || trail().goal;
  const plan = () => !!(props.goal || goal() || steps().length);
  /** A turn at work shows its plan above its line, a finished one has it inside (unless the reader has it open, or was away). */
  const above = () => (live() || props.kept || props.fold.key === "current-plan" || planOpen()) && plan();
  const done = () => props.goal?.done ?? steps().filter(s => s.status === "done" || s.status === "skipped").length;
  // Each line below is a whole phrase with its numbers in place, not words put together.
  const count = () => `${done()} of ${steps().length} done`;
  const result = () => {
    const g = props.goal;
    if (g?.phase === "blocked" || g?.phase === "paused") {
      const text = headline(g.current?.step.text ?? "");
      return g.phase === "blocked" ? `Stopped at “${text}”` : `Paused at “${text}”`;
    }
    if (g && (g.phase === "unmet" || g.phase === "checking" || g.checks.unverifiable)) return checkResult(g.checks);
    if (g?.skipped) return `${done() - g.skipped} done · ${g.skipped} skipped`;
    if (steps().length) return count();
    return g?.phase === "done" ? "Goal met" : "";
  };
  const mark = () => {
    const phase = props.goal?.phase;
    // The mark's name says what the words beside it say: a failed check, not a stop.
    if (phase === "unmet" || phase === "blocked" || phase === "paused") return phase;
    // Every step done, its checks not yet run: waiting on checks, not "not started".
    if (phase === "checking") return "unchecked";
    return props.goal?.checks.unverifiable ? "unverifiable" : (phase === "done" || (!phase && done() === steps().length)) ? "done" : "pending";
  };
  const status = () => {
    if (live()) return "";
    switch (props.goal?.phase) {
      case "blocked": return "Stopped";
      case "paused": return "Paused";
      case "unmet": return "Check failed";
      case "checking": return "Unchecked";
    }
    return props.goal?.checks.unverifiable ? "Unverified" : "";
  };
  const worked = () => props.summary || (props.fold.ms >= 1000 ? `Worked for ${fmtDuration(props.fold.ms)}` : "Worked");
  /** The one command its line speaks of, at work or in the background, once it has run for a moment. */
  const stop = createMemo(() => {
    const a = activity(), id = live() ? a?.call : props.on?.call, since = live() ? a?.since : props.on?.since;
    return !props.open && id && (!live() || (since && second() - since >= 1000)) && stoppable(props.session, id) ? id : undefined;
  });
  /** The finished turn's one line: with its plan inside, how that ended is what matters. */
  const folded = () => {
    if (above() || !plan()) return worked();
    // A turn that only set the goal has nothing else to say than its name.
    if (!steps().length || !WorkList.answered(props.fold)) return [!props.goal?.current && props.summary, result()].filter(Boolean).join(" · ") || headline(goal());
    // Every step done, and what its checks said of that: never "Done" beside a failed one.
    return planWords(props.fold, { done: done(), total: steps().length, status: status() }, props.out);
  };
  // A turn has ONE line, from its first step to its folded form: what it is doing while it works, the
  // same time all along, "Worked for …" in place once it ends. It never travels, and a reply without
  // any work has none.
  const lineShown = () => live() ? props.begun : !!props.summary || (plan() && !above());
  const since = createMemo(() => live() ? turnSince(props.session) : null);

  // The plan and the work open apart: each by its own line, right where that line is.
  const reading = () => chatReading(props.session).opened;
  const planKey = () => `plan:${props.fold.key}`;
  const planOpen = () => reading()[0]().has(planKey());
  const togglePlan = () => reading()[1](old => {
    const next = new Set(old);
    if (!next.delete(planKey())) next.add(planKey());
    return next;
  });
  /** The one step the closed plan shows: the one at hand, else the next, else the last. */
  const at = () => steps().find(s => s.status === "in_progress") ?? steps().find(s => s.status === "blocked") ?? steps().find(s => s.status === "pending") ?? steps().at(-1);
  /** How far along it is at a glance: one segment per step, in plan order. At work it says so for who can't see it; once over the words beside it do. */
  const Bar = () => <Show when={steps().length}><span class="plan-bar" role="img" aria-label={activity()?.step} aria-hidden={!activity()?.step}><For each={steps()}>{(s) => <i data-state={s.status} />}</For></span></Show>;
  /** The steps whose words the reader opened, by what stays the same when the plan changes. */
  const [told, setTold] = createSignal<ReadonlySet<string>>(new Set());
  const tell = (id: string) => setTold(old => new Set([...old].filter(x => x !== id).concat(old.has(id) ? [] : [id])));
  const List = () => <>
    <Show when={steps().length}><ol class="plan-list"><Index each={steps()}>{(s) => <PlanStep step={s()} live={live()} open={told().has(s().id)} toggle={() => tell(s().id)} />}</Index></ol></Show>
    <Show when={props.goal}><Suspense><GoalView session={props.session} cut={headline(goal()) !== plainWords(goal())} close={() => planOpen() && togglePlan()} /></Suspense></Show>
  </>;
  return <>
    <Show when={above()}>
      <div class="plan-block">
        <button type="button" class="turn-fold-head plan-heading" aria-expanded={planOpen()} onClick={togglePlan}>
          <span class="plan-top">
            <span class="plan-goal">{headline(goal()) || "Plan"}</span>
            <Show when={status()}><span class="plan-result" classList={{ "turn-fold-failed": props.goal?.phase === "unmet" }}>{status()}</span></Show>
            {/* At work its bar shows how far it is, and the list and the header say it. */}
            <Show when={!live() && steps().length}><span class="plan-progress">{count()}</span></Show>
            <Icon name="chevronDown" size={13} class="chev" />
          </span>
          <Bar />
          <Show when={!planOpen() && at()}>{(step) => <span class="plan-step plan-now" data-state={step().status}><Mark status={markOf(step(), live())} /><span class="step-name">{headline(step().text)}</span></span>}</Show>
        </button>
        <Show when={planOpen()}><List /></Show>
      </div>
    </Show>
    {/* (Waiting on the person, an approval or a question, is not work.) */}
    <TurnLine open={props.open} toggle={props.toggle} hidden={!lineShown()} still={props.open || (live() ? !!activity()?.tone : props.on?.kind !== "working")}
      mark={!live() && !props.on && !above() && (steps().length || props.goal?.checks.total) ? <Mark status={mark()} /> : undefined}>
      <Show when={live()} fallback={<Show when={props.on} fallback={<span class="turn-fold-sum">{folded()}</span>}>{(on) => <Goes of={on()} />}</Show>}>
        {/* (While it stands for nothing yet it isn't there, and a row further down has the words: WorkDetail.) */}
        <Show when={props.begun}><Action activity={activity()} words={props.summary} planned={above()} since={since()} foreground={props.foreground} /></Show>
      </Show>
    </TurnLine>
    <Show when={lineShown() && stop()}>{(call) => <StopOne session={props.session} call={call()} what={props.on?.words ?? activity()!.verb} />}</Show>
    <Show when={live() && lineShown()}><Help session={props.session} activity={props.activity} /></Show>
    <Show when={props.open && plan() && !above()}>
      <div class="plan-block plan-inside">
        <Show when={goal() && folded() !== headline(goal())}><div class="plan-goal">{headline(goal())}</div></Show>
        <List />
      </div>
    </Show>
  </>;
}
