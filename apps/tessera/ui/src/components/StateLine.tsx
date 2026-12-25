// What a chat is doing, on one line: the same signs, words and colours in the list, the tabs, the
// window and on the phone. lib/chatState.ts decides what it says.
import { Show } from "solid-js";
import { Dynamic } from "solid-js/web";
import type { SessionInfo } from "../proto/SessionInfo";
import { goesOn, lasts, stateWords, type ChatState, type StateSaid } from "../lib/chatState";
import { goToState, stateLeads } from "../lib/needs";
import { ago, timeOf, when } from "../lib/when";
import { Tessellate } from "./icons";

const SIGNS = { needs: "sq-approval", waiting: "sq-pending", stopped: "sq-error", done: "sq-new" };

/** One sign for each state. Alone, without words beside it (`tab`), what failed is a square like what waits: look here. */
export function StateSign(props: { of: ChatState["kind"] | undefined; tab?: boolean }) {
  return (
    <Show when={props.of === "working"} fallback={<Show when={SIGNS[(props.tab && props.of === "stopped" ? "needs" : props.of) as keyof typeof SIGNS]}>{(c) => <span class={`sq ${c()}`} />}</Show>}>
      <Tessellate size={8} />
    </Show>
  );
}

/** When it came out (`day`: under a heading that says the day), how long ago it failed, else for how long it goes on. */
export const sinceWords = (s: StateSaid | undefined, day?: boolean) =>
  !s?.since ? "" : s.kind === "done" ? (day ? timeOf : when)(s.since) : s.kind === "stopped" ? ago(s.since) : lasts(s);

/** Without a kind it is a quiet line. `here`: in its own window, where the time stands right behind the words as on its turn's line: "Build the planner · 48s in the background". */
export function StateLine(props: { of: StateSaid; day?: boolean; here?: boolean }) {
  const within = () => props.here && props.of.kind === "working" && goesOn(props.of);
  const Since = () => <Show when={sinceWords(props.of, props.day)}>{(t) => <span class="state-since">{t()}</span>}</Show>;
  return (
    <span class="state-line" data-state={props.of.kind}>
      <StateSign of={props.of.kind} />
      <span class="state-text">
        <span class="state-words">{props.of.words}</span>
        <Show when={within()}><Since /></Show>
        <Show when={props.of.more}><span class="state-more" classList={{ apart: !goesOn(props.of) }}>{props.of.more}</span></Show>
      </span>
      <Show when={!within()}><Since /></Show>
    </span>
  );
}

/** The line in the chat's own window: pressed, it leads to what it speaks of. */
export function StateHere(props: { of: ChatState; info: SessionInfo | undefined; paneId: string; class: string }) {
  // (Its chat can be deleted just now.)
  const to = () => props.info && stateLeads(props.info, props.of);
  return (
    <Dynamic component={to() ? "button" : "span"} type={to() ? "button" : undefined} class={props.class} title={stateWords(props.of)} aria-label={to() && stateWords(props.of)}
      onClick={() => to() && goToState(props.paneId, props.info!, to()!)}>
      <StateLine of={props.of} here />
    </Dynamic>
  );
}
