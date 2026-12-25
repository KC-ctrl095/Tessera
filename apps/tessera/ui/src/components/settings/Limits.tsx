// Settings → Usage: a subscription's usage limits (its 5-hour and weekly
// windows, and a model's own when one comes up), as the provider last
// reported them. A passive ChatGPT account check can refresh them too.
import { For, Show } from "solid-js";
import type { PlanCredits } from "../../proto/PlanCredits";
import { creditLine, levelOf } from "../../lib/usage-limits";
import type { PlanLimit } from "../../proto/PlanLimit";
import { whenIn } from "../../lib/when";
import { Icon } from "../icons";

const WEEK = 7 * 86_400_000;

/** "in 35 min", "in 2 h 10 min", "Tue, 9:00 AM", "Oct 14, 9:00 AM". */
function resetsIn(at: number, now: number): string {
  const min = Math.max(1, Math.round((at - now) / 60_000));
  if (min < 60) return `in ${min} min`;
  if (min < 24 * 60) return `in ${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ""}`;
  return whenIn(at, true, now);
}

/** How fresh the numbers are: "just now", "6:11 PM". */
export const asOf = (ts: number, now: number) => (now - ts < 60_000 ? "just now" : whenIn(ts, true, now));

function Meter(props: { limit: PlanLimit; credits?: PlanCredits; now: number }) {
  const l = () => props.limit;
  const level = () => levelOf(l(), props.credits);
  const pct = () => l().used_percent;
  const fill = () => Math.min(100, Math.max(0, pct() ?? 100));
  const value = () => {
    if (level() === "credits") return "Using credits";
    if (level() === "reached") return props.credits ? "No credits" : "Reached";
    if (pct() != null) return `${Math.round(pct()!)}% used`;
    return level() === "warning" ? "Almost used up" : l().status === "ok" ? "Within the limit" : "Usage unknown";
  };
  const reset = () => {
    const at = l().resets_at;
    if (at == null) return "Reset time unknown";
    return `Resets ${resetsIn(at, props.now)}`;
  };
  return (
    <div class="usage-limit" classList={{ warn: level() === "warning", full: level() === "reached" }}>
      <div class="usage-limit-line">
        <span class="usage-limit-name">{l().label}</span>
        <span class="usage-limit-value">
          <Show when={level() === "warning" || level() === "reached"}>
            <Icon name="alertCircle" size={13} />
          </Show>
          {value()}
        </span>
      </div>
      <Show when={pct() != null || level() === "reached" || level() === "credits"}><div
        class="usage-limit-track"
        role="meter"
        aria-label={l().label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(fill())}
        aria-valuetext={[value(), reset()].filter(Boolean).join(", ")}
      >
        <span class="usage-limit-fill" style={{ transform: `scaleX(${fill() / 100})` }} />
      </div></Show>
      <div class="usage-limit-reset">{reset()}</div>
    </div>
  );
}

/** Expired windows no longer count toward credit use, even while Usage stays open. */
export function PlanLimits(props: { limits?: PlanLimit[]; credits?: PlanCredits; now: number }) {
  const list = () => (props.limits ?? []).filter(l => l.resets_at == null ? props.now - l.updated_at < WEEK : l.resets_at > props.now);
  const credits = () => props.credits && props.now - props.credits.updated_at < WEEK ? props.credits : undefined;
  const line = () => creditLine(credits(), list().some((l) => levelOf(l) === "reached"));
  const latest = () => Math.max(credits()?.updated_at ?? 0, ...list().map((l) => l.updated_at));
  return (
    <Show when={props.limits}>
      <h5 class="ux-plan-limit-title">Limits set by this plan</h5>
      <Show when={list().length} fallback={<p class="usage-limits-none">Reported limits show here after its next reply or account check.</p>}>
        <div class="usage-limits">
          <For each={list()}>{(l) => <Meter limit={l} credits={credits()} now={props.now} />}</For>
        </div>
      </Show>
      <Show when={line()}>{(text) => <p class="usage-credits setting-help">{text()}</p>}</Show>
      <Show when={list().length || credits()}>
        <p class="usage-limits-asof">
          <Icon name="clock" size={12} />
          Updated {asOf(latest(), props.now)} · reported by the provider
        </p>
      </Show>
    </Show>
  );
}
