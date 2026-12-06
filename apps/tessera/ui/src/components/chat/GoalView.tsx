// The goal's whole picture, opened from the goal bar (TaskLedger.tsx) or /goal: loaded on first use.
import { For, Show, createSignal } from "solid-js";
import type { PlanStatus } from "../../proto/PlanStatus";
import type { CriterionState } from "../../proto/CriterionState";
import type { CriterionStatus } from "../../proto/CriterionStatus";
import { setSessionGoal } from "../../lib/actions";
import type { GoalStatus } from "../../lib/goal";
import type { SessionState } from "../../lib/store";
import { plural, relTime } from "../../lib/util";
import { Icon, type IconName } from "../icons";
import { GoalGlyph, PHASE } from "./TaskLedger";

const STATUS: Record<PlanStatus, { icon: IconName; label: string }> = {
  done: { icon: "circleCheck", label: "Done" },
  in_progress: { icon: "circleHalf", label: "In progress" },
  pending: { icon: "circle", label: "Not started" },
  blocked: { icon: "circleX", label: "Blocked" },
  skipped: { icon: "circleMinus", label: "Skipped" },
};

/** The whole picture: goal, progress, what's next, the steps, the checks, then the rest of the ledger. */
export default function GoalView(props: { g: GoalStatus; session: SessionState; close: () => void }) {
  const t = () => props.session.info.task!;
  const g = () => props.g;
  const [more, setMore] = createSignal(false);
  const next = () => {
    const x = g();
    if (x.current) return `${x.phase !== "working" && x.current.now ? "Stopped at" : x.current.now ? "Now" : "Next"}: step ${x.current.n}, ${x.current.text}`;
    if (x.phase === "blocked") return "Waiting: a blocked step needs something first.";
    if (x.phase === "checking") return "Next: verify the checks below.";
    if (x.phase === "unmet") return "A check below did not pass.";
    if (x.phase === "set") return "No plan yet.";
    return "";
  };
  const details = () => t().decisions.length + t().constraints.length + t().artifacts.length + t().notes.length;
  let panel!: HTMLDivElement;
  // Keyboard users land in the view; Escape (handled above) closes it.
  onMountFocus(() => panel);
  return (
    <div class="task-body goal-view" ref={panel} tabIndex={-1} role="dialog" aria-label="Goal and plan">
      <div class="goal-view-head">
        <span class={`goal-phase ph-${g().phase}`}>
          <GoalGlyph g={g()} />
          {PHASE[g().phase]}
        </span>
        <Show when={g().updatedAt}>
          <span class="goal-updated">Updated {relTime(g().updatedAt)}</span>
        </Show>
        <button type="button" class="icon-btn sm goal-close" aria-label="Close" onClick={() => props.close()}>
          <Icon name="x" size={13} />
        </button>
      </div>
      <p class="goal-view-goal" classList={{ empty: !g().goal }}>
        {g().goal || "No goal set. Type /goal and what this chat should achieve."}
      </p>
      <Show when={g().total}>
        <div class="goal-meter" role="img" aria-label={`${g().done} of ${g().total} steps done`}>
          <i style={{ width: `${(g().done / g().total) * 100}%` }} />
        </div>
        <div class="goal-meter-text">
          {g().done} of {plural(g().total, "step", "steps")} done
        </div>
      </Show>
      <Show when={next()}>
        <p class="goal-next">{next()}</p>
      </Show>
      <Show when={g().total}>
        <div class="ledger-sec">
          <div class="ledger-title">Steps</div>
          <ol class="plan">
            <For each={g().steps}>
              {(p) => (
                <li class={`plan-item st-${p.status}`}>
                  <Icon name={STATUS[p.status].icon} size={14} aria-label={STATUS[p.status].label} />
                  <span>{p.text}</span>
                </li>
              )}
            </For>
          </ol>
          <Show when={g().archivedSteps}>
            <p class="goal-archived">{plural(g().archivedSteps, "earlier finished step is", "earlier finished steps are")} in the archive.</p>
          </Show>
        </div>
      </Show>
      <Show when={!g().total && g().archivedSteps}>
        <p class="goal-archived">{plural(g().archivedSteps, "finished step", "finished steps")} from earlier work {g().archivedSteps === 1 ? "is" : "are"} in the archive.</p>
      </Show>
      <DoneWhen items={t().done_criteria} criteria={t().criteria ?? []} />
      <LedgerList title="Open questions" items={t().open_questions} icon="help" />
      <Show when={details()}>
        <button type="button" class="goal-more" aria-expanded={more()} onClick={() => setMore(!more())}>
          {more() ? "Fewer details" : "More details"}
          <Icon name="chevronDown" size={12} class="chev" />
        </button>
        <Show when={more()}>
          <LedgerList title="Decisions" items={t().decisions} icon="check" />
          <LedgerList title="Constraints" items={t().constraints} icon="lock" />
          <LedgerList title="Files and results" items={t().artifacts} icon="file" />
          <LedgerList title="Notes" items={t().notes} icon="bookmark" />
        </Show>
      </Show>
      <Show when={g().goal}>
        <div class="goal-view-foot">
          <button
            type="button"
            class="goal-clear"
            onClick={() => {
              props.close();
              void setSessionGoal(props.session.info.id, "");
            }}
          >
            Clear goal
          </button>
        </div>
      </Show>
    </div>
  );
}

/** Focus what `el` returns once it is in the page (without scrolling the chat). */
function onMountFocus(el: () => HTMLElement | undefined) {
  queueMicrotask(() => el()?.focus({ preventScroll: true }));
}

const CRITERION: Record<CriterionStatus, { icon: IconName; label: string }> = {
  unchecked: { icon: "circle", label: "Not checked yet" },
  met: { icon: "circleCheck", label: "Met" },
  unmet: { icon: "circleX", label: "Not met" },
  unverifiable: { icon: "help", label: "Can't be checked" },
};

/** "Done when" items with how each was checked (a tick, a cross…) and the evidence. */
function DoneWhen(props: { items: string[]; criteria: CriterionState[] }) {
  const checked = () => props.criteria.slice(0, props.items.length).filter((c) => c && c.status === "met").length;
  return (
    <Show when={props.items.length}>
      <div class="ledger-sec">
        <div class="ledger-title">
          Done when
          <span class="ledger-count">
            {checked()}/{props.items.length} verified
          </span>
        </div>
        <ul class="criteria">
          <For each={props.items}>
            {(x, i) => {
              const c = () => props.criteria[i()] ?? { status: "unchecked" as const, evidence: "" };
              return (
                <li class={`crit crit-${c().status}`}>
                  <Icon name={CRITERION[c().status]?.icon ?? "circle"} size={13} aria-label={CRITERION[c().status]?.label} />
                  <span class="crit-text">
                    {x}
                    <span class="crit-evidence">{c().evidence.trim() || CRITERION[c().status]?.label}</span>
                  </span>
                </li>
              );
            }}
          </For>
        </ul>
      </div>
    </Show>
  );
}

function LedgerList(props: { title: string; items: string[]; icon: IconName }) {
  return (
    <Show when={props.items.length}>
      <div class="ledger-sec">
        <div class="ledger-title">{props.title}</div>
        <ul>
          <For each={props.items}>
            {(x) => (
              <li>
                <Icon name={props.icon} size={13} />
                <span>{x}</span>
              </li>
            )}
          </For>
        </ul>
      </div>
    </Show>
  );
}
