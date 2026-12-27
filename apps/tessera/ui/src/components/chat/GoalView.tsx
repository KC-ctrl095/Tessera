// Only the evidence and ledger details load on opening the inline plan.
import { For, Show, createSignal } from "solid-js";
import { endGoal } from "../../lib/actions";
import type { SessionState } from "../../lib/store";
import { plural } from "../../lib/util";
import { Icon } from "../icons";
import { Mark } from "./TaskLedger";

/** What stands behind an opened plan: one quiet line that says what is in it. `cut`: the goal is shown by its name only. */
export default function GoalView(props: { session: SessionState; cut: boolean; close: () => void }) {
  const t = () => props.session.info.task!;
  const archived = () => Number(t().archived?.plan?.count ?? 0);
  const [more, setMore] = createSignal(false);
  const checks = () => !!t().done_criteria?.length;
  /** What is behind the line. Nothing: no line. */
  const inside = () => checks() ? props.cut ? "Goal and checks" : "Checks" : props.cut ? "Whole goal"
    : archived() || [t().open_questions, t().notes, t().decisions, t().constraints, t().artifacts].some(l => l?.length) ? "Notes" : "";
  const status = (i: number) => t().criteria?.[i]?.status ?? "unchecked";
  const list = (title: string, items: () => string[]) => (
    <Show when={items()?.length}>
      <h4>{title}</h4>
      <ul><For each={items()}>{text => <li>{text}</li>}</For></ul>
    </Show>
  );
  const Clear = () => <Show when={t().goal}>
    <div class="goal-actions">
      <button type="button" onClick={(e) => {
        // This button goes away with the goal: keep the keyboard in the same chat.
        const composer = e.currentTarget.closest(".pane")?.querySelector<HTMLTextAreaElement>(".composer textarea");
        props.close();
        void endGoal(props.session.info.id);
        composer?.focus({ preventScroll: true });
      }}>End this goal</button>
    </div>
  </Show>;
  return (
    <div class="goal-details" classList={{ open: more() }}>
      <Show when={inside()} fallback={<Clear />}>
        <button type="button" class="goal-summary" aria-expanded={more()} onClick={() => setMore(!more())}>
          <span class="goal-more">{inside()}</span>
          <Icon name="chevronDown" size={13} class="chev" />
        </button>
        <Show when={more()}>
          <Show when={props.cut}><p class="goal-text">{t().goal}</p></Show>
          <Show when={archived()}><p>{plural(archived(), "earlier step", "earlier steps")} in the archive</p></Show>
          <Show when={checks()}>
            <h4>Done when</h4>
            <For each={t().done_criteria}>{(text, i) => {
              const state = () => t().criteria?.[i()];
              return <div class="plan-check">
                <Mark status={status(i())} />
                <div>{text}
                  <Show when={status(i()) === "unverifiable"}> · Could not be checked</Show>
                  <Show when={status(i()) === "unmet"}> · Check failed</Show>
                  <Show when={state()?.evidence}><p>{state()?.evidence}</p></Show>
                </div>
              </div>;
            }}</For>
          </Show>
          {list("Open questions", () => t().open_questions)}
          {list("Notes", () => t().notes)}
          {list("Decisions", () => t().decisions)}
          {list("Limits", () => t().constraints)}
          {list("Files and results", () => t().artifacts)}
          <Clear />
        </Show>
      </Show>
    </div>
  );
}
