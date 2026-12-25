// Settings → Usage, pricing: what subscriptions save compared with paying
// per token (`set_subscription`), and prices for models Tessera has none
// for (`set_model_price`). The numbers come from the usage report.
import { For, Show, createSignal } from "solid-js";
import type { Price } from "../../proto/Price";
import type { SubscriptionInfo } from "../../proto/SubscriptionInfo";
import { call, findModel, modelLabel } from "../../lib/store";
import { errorMessage, openSettings, toast } from "../../lib/ui";
import { fmtCost } from "../../lib/util";
import { Icon, Spinner } from "../icons";
import { PlanLimits } from "./Limits";

/** An average month, as the server spreads a plan's fee over a period. */
export const MONTH_MS = 30.44 * 86_400_000;
export const FAST_ESTIMATE = "Some fast usage is estimated at the standard rate.";

export const money = (usd: number) => (usd > 0 ? fmtCost(usd) ?? "$0" : "$0");
const perMonth = (usd: number) => `${usd >= 100 || Number.isInteger(usd) ? `$${Math.round(usd)}` : `$${usd.toFixed(2)}`}/month`;
const parseUsd = (v: string) => {
  const cleaned = v.replace(/[$,\s]/g, "");
  const n = Number(cleaned);
  return cleaned && Number.isFinite(n) && n >= 0 ? n : null;
};

/** One subscription: its usage limits; with `plans`, also its plan and what the same use would cost per token. */
export function SubscriptionCard(props: { sub: SubscriptionInfo; planCost: number; periodLabel: string; plans: boolean; now: number; onSaved: () => void }) {
  const [editing, setEditing] = createSignal(false);
  const [name, setName] = createSignal("");
  const [price, setPrice] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const set = () => props.sub.monthly_usd != null;
  const planCost = () => props.planCost;
  const api = () => props.sub.api_cost_usd;
  const saved = () => (api() ?? 0) - planCost();
  const open = () => {
    setName(props.sub.plan ?? "");
    setPrice(props.sub.monthly_usd != null ? String(props.sub.monthly_usd) : "");
    setError(null);
    setEditing(true);
  };
  /** Both absent forgets the plan. */
  const save = async (plan?: string, monthly_usd?: number) => {
    if (busy()) return;
    setBusy(true);
    setError(null);
    try {
      await call({ method: "set_subscription", params: { provider: props.sub.provider, plan, monthly_usd } });
      setEditing(false);
      props.onSaved();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const submit = (e: Event) => {
    e.preventDefault();
    const usd = parseUsd(price());
    if (usd === null) return setError("Enter what the plan costs per month, like 20.");
    void save(name().trim() || undefined, usd);
  };
  /** Bars on one scale: the plan's share of the period, and the same use per token. */
  const top = () => Math.max(planCost(), api() ?? 0, 1e-9);

  return (
    <div class="card usage-card usage-sub">
      <div class="usage-sub-head">
        <span class="usage-sub-icon">
          <Icon name="gauge" size={15} />
        </span>
        <div class="grow">
          <div class="setting-title">{props.sub.label}</div>
          <Show when={props.plans || set()}>
            <div class="setting-help">
              <Show when={set()} fallback={props.sub.plan ? `${props.sub.plan} · monthly price unknown` : "Monthly price unknown"}>
                {props.sub.plan ? `${props.sub.plan} · ` : ""}
                {perMonth(props.sub.monthly_usd!)}
              </Show>
            </div>
          </Show>
        </div>
        <Show when={props.plans && !editing()}>
          <button type="button" class="btn btn-sm btn-ghost" onClick={open}>
            Edit estimate
          </button>
        </Show>
      </div>

      <Show when={props.sub.plan_note}><p class="setting-help usage-plan-note">{props.sub.plan_note}</p></Show>
      <PlanLimits limits={props.sub.limits} credits={props.sub.credits} now={props.now} />

      <Show when={props.plans && editing()}>
        <p class="setting-help">This changes Tessera's estimate, not your subscription or your bill.</p>
        <form class="usage-plan-form" onSubmit={submit}>
          <label class="field">
            <span class="field-label">Plan</span>
            <input class="input" value={name()} placeholder="Name it" maxLength={40} onInput={(e) => setName(e.currentTarget.value)} />
          </label>
          <label class="field">
            <span class="field-label">Per month</span>
            <span class="usage-usd">
              <span aria-hidden="true">$</span>
              <input class="input" inputmode="decimal" value={price()} placeholder="20" aria-label="Monthly price in US dollars" onInput={(e) => setPrice(e.currentTarget.value)} />
            </span>
          </label>
          <div class="usage-plan-actions">
            <Show when={editing()}>
              <button type="button" class="btn btn-ghost" onClick={() => setEditing(false)}>
                Cancel
              </button>
            </Show>
            <button type="submit" class="btn" disabled={busy()}>
              <Show when={busy()}>
                <Spinner size={13} />
              </Show>
              Save
            </button>
          </div>
        </form>
        <Show when={set()}>
          <button type="button" class="link-btn usage-plan-clear" disabled={busy()} onClick={() => void save()}>
            Clear estimate
          </button>
        </Show>
        <Show when={error()}>
          <div class="form-error">{error()}</div>
        </Show>
      </Show>

      <Show when={props.plans && set() && !editing()}>
        <Show
          when={props.sub.requests > 0}
          fallback={<p class="setting-help usage-sub-empty">Not used {props.periodLabel}.</p>}
        >
          <div class="usage-compare">
            <div class="usage-compare-row">
              <span class="usage-compare-label">Your plan</span>
              <span class="usage-compare-track">
                <span class="usage-compare-fill plan" style={{ transform: `scaleX(${Math.max(0.008, planCost() / top())})` }} />
              </span>
              <span class="usage-compare-value">{money(planCost())}</span>
            </div>
            <div class="usage-compare-row">
              <span class="usage-compare-label">At API prices</span>
              <span class="usage-compare-track">
                <span class="usage-compare-fill api" style={{ transform: `scaleX(${Math.max(0.008, (api() ?? 0) / top())})` }} />
              </span>
              <span class="usage-compare-value">{api() == null ? "Unknown" : money(api()!)}</span>
            </div>
          </div>
          <Show when={props.sub.api_fast_price_fallback}>
            <p class="setting-help">{FAST_ESTIMATE}</p>
          </Show>
          <p class="usage-verdict" classList={{ good: saved() >= 0 }}>
            <Show
              when={api() != null}
              fallback={<>Tessera doesn't know the per-token prices of these models, so it can't compare.</>}
            >
              <Show when={saved() >= 0} fallback={<>Paying per token would have cost {money(-saved())} less {props.periodLabel}.</>}>
                <Icon name="check" size={14} stroke={2.4} />
                Estimated savings: {money(saved())} {props.periodLabel}
                <Show when={planCost() > 0 && api()! >= planCost() * 1.5}> ({(api()! / planCost()).toFixed(1)}× its price)</Show>.
              </Show>
            </Show>
          </p>
        </Show>
      </Show>
    </div>
  );
}

/** No subscriptions on this server: what the comparison needs, in plain words. */
export function NoSubscriptions() {
  return (
    <div class="card usage-card usage-sub">
      <div class="usage-sub-head">
        <span class="usage-sub-icon">
          <Icon name="gauge" size={15} />
        </span>
        <div class="grow">
          <div class="setting-title">No subscriptions in use</div>
          <div class="setting-help">
            Sign in with ChatGPT in{" "}
            <button type="button" class="link-btn" onClick={() => openSettings({ tab: "models", id: "model-accounts" })}>
              Models
            </button>
            , or use your Claude Pro, Max or Ultra plan through Claude Code, and this page shows its reported limits and compares the plan with what the same use would cost per token.
          </div>
        </div>
      </div>
    </div>
  );
}

/** Models without a known price: say so, and let the user set one. */
export function UnpricedNote(props: { models: string[]; overrides: {model: string; price: Price}[]; onSaved: () => void }) {
  const [open, setOpen] = createSignal(false);
  const name = (ref: string) => {
    const i = ref.indexOf("/");
    return i > 0 ? modelLabel({ provider: ref.slice(0, i), model: ref.slice(i + 1) }) : ref;
  };
  const live = (ref: string) => {
    const i = ref.indexOf("/");
    return !!findModel({ provider: ref.slice(0, i), model: ref.slice(i + 1) })?.facts;
  };
  const historical = () => props.models.filter(ref => !live(ref));
  const unlisted = (ref: string, price?: Price) => (
    <li class="usage-price">
      <div class="usage-model">
        <span class="usage-model-name">{name(ref)}</span>
        <span class="usage-model-provider">{ref.split("/", 1)[0]}</span>
      </div>
      <PriceRow model={ref} label={name(ref)} price={price} custom={!!price} onSaved={props.onSaved} />
    </li>
  );
  return (
    <div class="usage-unpriced" classList={{ open: open() }} id="usage-model-prices" tabIndex={-1} role="group" aria-label="Model price estimates">
      <div class="usage-unpriced-line">
        <Icon name="info" size={14} />
        <span>
          <Show when={props.models.length} fallback="You set prices for models without a price editor in Models.">
            No price known for {props.models.map(name).join(", ")}. Tessera leaves unknown prices out of the cost estimate.
          </Show>{" "}
          <Show when={props.models.some(live)}>
            <button type="button" class="link-btn" onClick={() => openSettings({ tab: "models", id: "model-accounts" })}>Model prices in Models</button>{" "}
          </Show>
          <Show when={historical().length || props.overrides.length}>
            <button type="button" class="link-btn" aria-expanded={open()} onClick={() => setOpen(!open())}>{open() ? "Done" : "Edit unlisted prices"}</button>
          </Show>
        </span>
      </div>
      <Show when={open()}>
        <ul class="usage-prices">
          <For each={historical()}>{(m) => unlisted(m)}</For>
          <For each={props.overrides}>{(m) => unlisted(m.model, m.price)}</For>
        </ul>
      </Show>
    </div>
  );
}

export function PriceRow(props: { model: string; label: string; onSaved: () => void; price?: {input: number; output: number; cache_read?: number; cache_write?: number}; custom?: boolean }) {
  const [input, setInput] = createSignal(props.price?.input.toString() ?? "");
  const [output, setOutput] = createSignal(props.price?.output.toString() ?? "");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const i = props.model.indexOf("/");
  const provider = props.model.slice(0, i);
  const model = props.model.slice(i + 1);
  const save = async (price?: { input: number; output: number }) => {
    if (busy()) return;
    setBusy(true);
    setError(null);
    try {
      await call({ method: "set_model_price", params: { provider, model, price } });
      toast({ level: "success", message: price ? `Price saved for ${props.label}` : "Your price cleared. Using automatic prices if available.", timeout: 1800 });
      setInput(price ? String(price.input) : "");
      setOutput(price ? String(price.output) : "");
      props.onSaved();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const submit = (e: Event) => {
    e.preventDefault();
    const a = parseUsd(input());
    const b = parseUsd(output());
    if (a === null || b === null) return setError("Enter both prices, in dollars per million tokens (0 is fine).");
    void save({ ...props.price, input: a, output: b });
  };
  return (
    <div class="ux-price-edit">
      <p class="setting-help">{props.custom ? 'Your price' : 'Override price estimate'} · US dollars per million tokens. This changes estimates, not your bill.</p>
      <form class="usage-price-form" onSubmit={submit}>
        <label>
          <span class="field-label">Input ($)</span>
          <input class="input" inputmode="decimal" aria-label={`${props.label}: input price per million tokens`} value={input()} onInput={(e) => setInput(e.currentTarget.value)} />
        </label>
        <label>
          <span class="field-label">Output ($)</span>
          <input class="input" inputmode="decimal" aria-label={`${props.label}: output price per million tokens`} value={output()} onInput={(e) => setOutput(e.currentTarget.value)} />
        </label>
        <button type="submit" class="btn btn-sm" disabled={busy()}>
          <Show when={busy()}>
            <Spinner size={12} />
          </Show>
          Save
        </button>
        <Show when={props.custom} fallback={<Show when={!props.price}><button type="button" class="btn btn-sm btn-ghost" disabled={busy()} onClick={() => void save({input: 0, output: 0})}>Count as $0</button></Show>}>
          <button type="button" class="btn btn-sm btn-ghost" disabled={busy()} onClick={() => void save()}>Back to automatic</button>
        </Show>
      </form>
      <Show when={error()}><div class="form-error" role="status">{error()}</div></Show>
    </div>
  );
}
