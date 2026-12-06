import { For, Show, Suspense, createEffect, createMemo, createSignal, lazy, onCleanup } from "solid-js";
import { unwrap } from "solid-js/store";
import { onPaneAction } from "../../lib/bus";
import { goalShown, goalStatus, type GoalPhase, type GoalStatus } from "../../lib/goal";
import { isBusy, type SessionState } from "../../lib/store";
import { plural } from "../../lib/util";
import { Icon } from "../icons";
import "../../styles/goal.css";

const GoalView = lazy(() => import("./GoalView"));

export const PHASE: Record<GoalPhase, string> = {
  working: "Working on it",
  paused: "Paused",
  blocked: "Blocked",
  checking: "Not verified yet",
  unmet: "A check did not pass",
  done: "Done",
  set: "Goal set",
};

/** How the "done when" checks came out, in words ("2 met, 1 not checked yet"). */
function checksLine(c: GoalStatus["checks"]): string {
  if (!c.total) return "";
  if (c.met === c.total) return c.total === 1 ? "its check is met" : `all ${c.total} checks met`;
  const parts: string[] = [];
  if (c.met) parts.push(`${c.met} met`);
  if (c.unmet) parts.push(`${c.unmet} not met`);
  if (c.open) parts.push(`${c.open} not checked yet`);
  return parts.join(", ");
}

/** The bar's second line: the step at hand, or what the state means. Empty: nothing to add. */
function statusLine(g: GoalStatus): string {
  switch (g.phase) {
    case "working":
      return g.current ? `${g.current.now ? "Now" : "Next"}: ${g.current.text}` : g.total ? "Checking the work" : "";
    case "paused":
      return g.current ? (g.current.now ? `Paused at: ${g.current.text}` : `Paused · next: ${g.current.text}`) : "Paused";
    case "blocked": {
      const b = g.steps.find((p) => p.status === "blocked");
      return b ? `Blocked: ${b.text}` : "Blocked";
    }
    case "checking":
      return `Steps done · ${plural(g.checks.open, "check", "checks")} not verified yet`;
    case "unmet":
      return `Steps done · ${plural(g.checks.unmet, "check", "checks")} not met`;
    case "done":
      return g.checks.total ? `Done · ${checksLine(g.checks)}` : "Done";
    case "set":
      return "";
  }
}

/** Where the goal stands, as one tessera in the phase's colour (a plan step's square, larger). */
export function GoalGlyph(props: { g: GoalStatus }) {
  return (
    <span class={`goal-glyph ph-${props.g.phase}`} aria-hidden="true">
      <i class="sq" />
    </span>
  );
}

/**
 * The goal of a chat, as a slim bar just above the composer: the goal in the owner's words,
 * the step at hand and honest progress, all read from the task ledger. Done, it says so and
 * steps aside once the chat moves on. Pressing it (or `/goal` alone) opens the whole picture
 * upward, over the chat: steps, "done when" checks and whether they were verified, what's next.
 */
export function GoalStrip(props: { session: SessionState; paneId: string }) {
  const [open, setOpen] = createSignal(false);
  let root!: HTMLElement;
  const s = () => props.session;
  // History is read only when a goal is done, as a plain array: a store read per entry in a long turn costs every update.
  const history = () => {
    s().entriesVersion;
    const all = s().entries;
    all.length;
    return unwrap(all);
  };
  const g = createMemo(() => goalStatus(s().info.task, isBusy(s().info) || !!s().streaming, history));
  const shown = () => goalShown(g());
  createEffect(() => {
    if (!g()) setOpen(false);
  });
  onCleanup(
    onPaneAction(props.paneId, (a) => {
      if (a === "goal" && g()) setOpen(true);
    }),
  );

  // The view floats over the chat: a press outside it, or Escape from inside it or this chat's
  // composer (where /goal opened it), puts it away.
  createEffect(() => {
    if (!open()) return;
    const down = (e: PointerEvent) => {
      if (!root.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      const dock = root.closest(".composer-dock");
      if (e.key === "Escape" && (dock ?? root).contains(document.activeElement)) {
        e.stopPropagation();
        // Keyboard focus goes back to the bar (or, with the bar stepped aside, the composer).
        const back = root.contains(document.activeElement) ? (root.querySelector<HTMLElement>(".goal-row") ?? dock?.querySelector<HTMLElement>("textarea")) : null;
        setOpen(false);
        back?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("keydown", key, true);
    onCleanup(() => {
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("keydown", key, true);
    });
  });

  const line = () => (g() ? statusLine(g()!) : "");
  const label = () => {
    const x = g()!;
    return `${x.goal ? `Goal: ${x.goal}` : "Plan"}. ${PHASE[x.phase]}${x.total ? `, ${x.done} of ${x.total} steps done` : ""}.`;
  };

  return (
    <Show when={g() && (shown() || open())}>
      <section class="goal" ref={root} classList={{ open: open(), "has-line": !!line() }} data-phase={g()!.phase} aria-label="Goal">
        <Show when={shown()}>
          <button type="button" class="goal-row" aria-expanded={open()} aria-label={label()} onClick={() => setOpen(!open())}>
            <Show when={g()!.goal}>
              <span class="goal-label" aria-hidden="true">Goal</span>
            </Show>
            <span class="goal-lines">
              <span class="goal-text" classList={{ plan: !g()!.goal }}>
                {g()!.goal || "Plan"}
              </span>
              <Show when={line()}>
                <span class="goal-line">{line()}</span>
              </Show>
            </span>
            <Show when={g()!.total && g()!.phase !== "done"}>
              <span class="goal-progress" aria-hidden="true">
                <span class="goal-squares">
                  <For each={g()!.steps.slice(0, 12)}>{(p) => <i class={`sq sq-plan-${p.status}`} />}</For>
                </span>
                <span class="goal-count">
                  {g()!.done}/{g()!.total}
                </span>
              </span>
            </Show>
            <Icon name="chevronDown" size={13} class="chev goal-chev" />
          </button>
        </Show>
        <Show when={open()}>
          <Suspense>
            <GoalView g={g()!} session={s()} close={() => setOpen(false)} />
          </Suspense>
        </Show>
      </section>
    </Show>
  );
}
