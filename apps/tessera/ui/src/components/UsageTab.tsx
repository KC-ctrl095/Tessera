// Settings → Usage: the history as a chart (UsageChart.tsx), and under it everything about the time it shows, or
// about the column picked in it: totals, plan limits, request kinds and each model’s rates and costs. Costs are
// estimates from list prices the server knows, seen two ways: at pay-per-token (API) prices, or as what you pay
// with subscriptions (their plans, against what the same use would cost per token).
import { For, Show, batch, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import type { DayUsage } from "../proto/DayUsage";
import type { ModelUsage } from "../proto/ModelUsage";
import type { SubscriptionInfo } from "../proto/SubscriptionInfo";
import type { UsageReport } from "../proto/UsageReport";
import type { UsageTotals } from "../proto/UsageTotals";
import { isLocalEndpoint } from "../lib/app";
import { call, findModel, modelLabel, providersTick, state } from "../lib/store";
import { RpcError } from "../lib/transport";
import { factSource } from "../lib/model-facts";
import { modelUsageRows, usagePriceText } from "../lib/usage-prices";
import { HOUR, RANGES, type Range, type Span, dayNo, dayOf, instantOf, keyOf as dayKey, rangeSpan, same, trackOf, whenText } from "../lib/usageView";
import { errorMessage } from "../lib/ui";
import { fmtCost, fmtTokens, lsGet, lsSet, plural, utcOffsets } from "../lib/util";
import { whenIn } from "../lib/when";
import { UsageChart } from "./UsageChart";
import { Icon } from "./icons";
import { Unfold } from "./settings/kit";
import { Segmented } from "./controls";
import { Toggle } from "./primitives";
import { FAST_ESTIMATE, MONTH_MS, NoSubscriptions, SubscriptionCard, UnpricedNote, money } from "./settings/Pricing";
import "../styles/usage.css";
import "../styles/ux-model.css";

type Measure = "tokens" | "requests" | "cost";
/** Costs at pay-per-token prices, or what you pay (subscription plans plus per-token billing). */
type Pricing = "api" | "plans";

const KIND_LABEL: Record<string, string> = {
  chat: "Chats",
  subagent: "Helpers",
  memory: "Memory & learning",
  title: "Chat titles",
  compaction: "Summaries",
  job: "Scheduled tasks",
  other: "Other",
};
const KIND_HELP: Record<string, string> = {
  chat: "Your chats, bots and channels",
  subagent: "Helpers an agent started for part of a task",
  memory: "Reviewing chats to remember what matters and learn skills",
  title: "Naming new chats",
  compaction: "Summing up long chats so they fit",
  job: "Prompts that ran on a schedule",
  other: "Everything else",
};

const [pricing, setPricingSignal] = createSignal<Pricing>(lsGet<Pricing>("tessera.usage.pricing", "api") === "plans" ? "plans" : "api");
const setPricing = (v: Pricing) => {
  setPricingSignal(v);
  lsSet("tessera.usage.pricing", v);
};
/** The server knows API-equivalent costs and subscriptions (else: one cost, as billed). */
const [twoWays, setTwoWays] = createSignal(false);
/** The cost the page shows: at API prices (older servers: as billed), or billed per token. */
const costOf = (u: UsageTotals): number | undefined => (twoWays() && pricing() === "api" ? u.api_cost_usd ?? u.cost_usd : u.cost_usd);
const OWN = "Runs on your own computer";
/** On this computer or network, by the server's own rule. (It bills a service on the internet that has no key
 *  as `local` too: what that one costs nobody knows.) */
const atHome = (url = "") => isLocalEndpoint(url) || /^https?:\/\/([^/.[]+|[^/]+\.(internal|intranet|localhost)(:\d+)?)(\/|$)/i.test(url);
/** Models that run at their makers only: what answers for them at home passes it on, and somebody pays for that. */
const SOLD = /(^|\/)(claude|gemini|gpt-[3-9])/i;
const freeLocal = (m: ModelUsage) => m.billing === "local" && costOf(m.totals) == null && !m.price && !SOLD.test(m.model) && atHome(providerOf(m.provider)?.base_url);
const priceTip = (m: ModelUsage) => {
  if (freeLocal(m)) return OWN;
  if (!m.price) return costOf(m.totals) == null ? "No known price for this model" : undefined;
  const src = priceSource(m);
  return `$${m.price.input} in · $${m.price.output} out per million tokens (${src})`;
};
const priceSource = (m: ModelUsage) => {
  if (freeLocal(m)) return OWN;
  if (!m.price) return "No known rate for this model";
  return m.price_origin ? factSource(m.price_origin) : m.price_source === "custom" ? "Set by you" : m.price_source === "catalog" ? "From the public price list" : "Source not reported";
};

const tokensOf = (u: UsageTotals) => u.input + u.output + u.cache_read + u.cache_write;
const valueOf = (u: UsageTotals, m: Measure) => (m === "tokens" ? tokensOf(u) : m === "requests" ? u.requests : costOf(u) ?? 0);
const keyOf = (m: { provider: string; model: string }) => `${m.provider}/${m.model}`;
const nameOf = (m: { provider: string; model: string }) => modelLabel({ provider: m.provider, model: m.model }) || m.model;
/** Use stays in the history after its account is gone: subscriptions keep the names the server gives them. */
const PLAN_NAMES: Record<string, string> = { "claude-code": "Claude (your subscription)", "openai-codex": "ChatGPT (subscription)" };
const providerOf = (id: string) => state.providers.find((p) => p.id === id);
const fmtInt = (n: number) => Math.round(n).toLocaleString();
/** Cost as text: unknown (no price) is not zero. */
const costText = (u: UsageTotals) => {
  const c = costOf(u);
  return c == null ? "Unknown" : c > 0 ? fmtCost(c) ?? "$0" : "$0";
};
const fmtMeasure = (v: number, m: Measure) => (m === "cost" ? (v > 0 ? fmtCost(v) ?? "$0" : "$0") : m === "requests" ? fmtInt(v) : fmtTokens(v));

const ZERO: UsageTotals = { requests: 0, input: 0, output: 0, cache_read: 0, cache_write: 0 };
function addTotals(a: UsageTotals, b: UsageTotals): UsageTotals {
  const sum = (x: number | undefined, y: number | undefined) => (x == null && y == null ? undefined : (x ?? 0) + (y ?? 0));
  const cost = sum(a.cost_usd, b.cost_usd), api = sum(a.api_cost_usd, b.api_cost_usd);
  return {
    requests: a.requests + b.requests,
    input: a.input + b.input,
    output: a.output + b.output,
    cache_read: a.cache_read + b.cache_read,
    cache_write: a.cache_write + b.cache_write,
    ...(cost === undefined ? {} : { cost_usd: cost }),
    ...(api === undefined ? {} : { api_cost_usd: api }),
    ...(a.cost_fast_price_fallback || b.cost_fast_price_fallback ? { cost_fast_price_fallback: true } : {}),
    ...(a.api_fast_price_fallback || b.api_fast_price_fallback ? { api_fast_price_fallback: true } : {}),
  };
}

// ── what the server told: kept while the app runs, so Usage opens with it at once ──

/** The days with use, by their key. All of them once `whole`. */
const [days, setDays] = createSignal(new Map<string, DayUsage>());
const [whole, setWhole] = createSignal(false);
/** Reports by the time they are about. */
const [reports, setReports] = createSignal(new Map<string, UsageReport>());
/** The server can tell the hours of a day. */
const [hourly, setHourly] = createSignal(true);
/** Where all of it comes from, the last day that was still going on when it came, and the day from which on every day is here. */
let source = { server: "", rest: "", day: 0, since: 0 };
/** The newest look: what an older one asked for is no longer wanted. */
let gen = 0;
const spanKey = (s: Span) => `${s[0].toFixed(3)}-${s[1].toFixed(3)}`;
/** The day of the first use, known from the last time while the history is on its way. */
const FIRST = "tessera.usage.first";
/** So many days are asked for with one another: a busy month is some 30 kB. */
const PART = 31;

// ── the tab ──────────────────────────────────────────────────────────────

const [today, setToday] = createSignal(dayOf(Date.now()));
/** The range chosen, or a time of the user's own: moved, zoomed or looked inside. */
const [range, setRange] = createSignal<Range | null>("1m");
const [own, setOwn] = createSignal<Span>([0, 1]);
const [pick, setPick] = createSignal<Span | null>(null);
/** What was shown before looking inside a column. */
const [trail, setTrail] = createSignal<(Range | Span)[]>([]);
const [measure, setMeasure] = createSignal<Measure>("tokens");
const [stacked, setStacked] = createSignal(true);

export function UsageTab() {
  const [error, setError] = createSignal<unknown>(null);
  const [loading, setLoading] = createSignal(false);
  const [checked, setChecked] = createSignal<number>();
  /** The clock the limits' reset times and freshness are read against. */
  const [now, setNow] = createSignal(Date.now());
  /** What all chats used so far, whichever device they were written on. */
  const used = () => Object.values(state.sessions).reduce((n, s) => n + s.info.usage.input + s.info.usage.output, 0);
  let counted = used();
  const tick = setInterval(() => {
    setNow(Date.now());
    // Left open, the page moves on by itself.
    if (document.hidden || loading() || used() === counted) return;
    counted = used();
    void load();
  }, 30_000);
  onCleanup(() => clearInterval(tick));

  // ── the time shown ──
  const first = createMemo(() => {
    let min = today();
    for (const key of days().keys()) min = Math.min(min, dayNo(key));
    return whole() ? min : Math.min(min, lsGet<number>(FIRST, min));
  });
  const win = createMemo<Span>(() => (range() ? rangeSpan(range()!, first(), today()) : own()), [0, 1], { equals: same });
  /** What the page is about: the picked column, else all that is shown. */
  const shown = createMemo<Span>(() => pick() ?? win(), [0, 1], { equals: same });
  const choose = (r: Range) =>
    batch(() => {
      setTrail([]);
      setPick(null);
      setRange(r);
    });
  const show = (s: Span) =>
    batch(() => {
      if (!same(s, win())) setRange(RANGES.find((r) => same(rangeSpan(r.value, first(), today()), s))?.value ?? null);
      setOwn(s);
    });
  const lookInside = (s: Span) =>
    batch(() => {
      setTrail((t) => [...t, range() ?? win()]);
      setPick(null);
      show(s);
    });
  const back = () =>
    batch(() => {
      const to = trail()[trail().length - 1];
      setTrail((t) => t.slice(0, -1));
      if (typeof to === "string") setRange(to);
      else if (to) show(to);
    });

  // ── asking the server ──
  let open = true;
  onCleanup(() => (open = false));
  /**
   * One report; says when the first use of all was (0: a server from before it did). Every day of it comes with it,
   * `every` or not: of a long time only today, the others come in parts (`history`).
   */
  const ask = async (s: Span, every = s[1] - s[0] <= PART) => {
    // Days are this device's (its time zone, summer time included), not the server's.
    const from = Math.max(0, instantOf(s[0])), a = every ? s[0] : today(), g = gen;
    const r = await call<UsageReport>({
      method: "get_usage",
      params: { from, ...(instantOf(s[1]) > Date.now() ? {} : { to: instantOf(s[1]) - 1 }), utc_offsets: utcOffsets(from), ...(every ? {} : { days_from: dayKey(a) }) },
    });
    const begin = r.first ? dayOf(r.first) : 0;
    if (g !== gen) return begin;
    batch(() => {
      setTwoWays(Array.isArray(r.subscriptions));
      if (begin) lsSet(FIRST, begin);
      if (Number.isInteger(s[0]) && Number.isInteger(s[1])) {
        setDays((m) => new Map([...[...m].filter(([k]) => k < dayKey(a) || k >= dayKey(s[1])), ...r.by_day.map((d) => [d.day, d] as const)]));
        if (s[1] >= source.since) source.since = Math.min(source.since, a);
      }
      if (s[1] - s[0] === 1) setHourly(!!r.by_hour);
      setReports((m) => new Map(m).set(spanKey(s), r));
      setNow(Date.now());
      setChecked(Date.now());
      setError(null);
    });
    return begin;
  };
  /**
   * The days before those that are here, back to the first one: a part at a time, and only as long as the page is open.
   * So what is pressed meanwhile waits for a month of days at most, or for as many as the line brings at once.
   */
  const history = async (begin: number, g: number) => {
    for (let n = PART; source.since > begin; ) {
      const at = performance.now();
      await ask([begin && Math.max(begin, source.since - n), source.since], true);
      if (!open || g !== gen) return;
      n = Math.max(PART, Math.round((n * 400) / (performance.now() - at)));
    }
    setWhole(true);
    lsSet(FIRST, first());
    const all = rangeSpan("all", first(), today());
    if (!reports().has(spanKey(all))) await ask(all);
  };
  /** Opening Usage also rechecks account plans on the server, shared across devices and throttled to one attempt per account per 10 minutes. */
  const load = async (fresh = false) => {
    const g = ++gen, server = state.conn.serverId ?? "", rest = `${new Date().getTimezoneOffset()} ${providersTick()}`, last = source.day;
    batch(() => {
      setToday(dayOf(Date.now()));
      if (server !== source.server) {
        // Another server's days have no business here.
        setDays(new Map());
        setReports(new Map());
        setWhole(false);
      }
      // Other prices or another time zone change every day: what is shown stays until the new numbers come.
      if (server !== source.server || rest !== source.rest) fresh = true;
      if (fresh) setReports((m) => new Map([...m].filter(([k]) => k === spanKey(shown()) || k === spanKey(win()))));
    });
    source = { server, rest, day: today(), since: fresh ? today() + 1 : source.since };
    const spans: Span[] = [shown(), ...(win()[1] - win()[0] === 1 && !same(win(), shown()) ? [win()] : [])];
    const asked = spans.map((s) => ask(s));
    // What came since the last look, unless the time shown brings its days.
    if (!fresh && !spans.some((s) => s[1] - s[0] <= PART && s[0] <= last && s[1] > today())) asked.push(ask([last, today() + 1], true));
    setLoading(true);
    try {
      const [begin] = await Promise.all(asked);
      if (open && g === gen) await history(begin, g);
    } catch (e) {
      if (g === gen) setError(e);
    } finally {
      if (g === gen) setLoading(false);
    }
  };
  createEffect(on(providersTick, () => void load()));
  // Another time is looked at: its own report, once the hand rests. Days that are over don't change.
  let soon: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(soon));
  createEffect(
    on(
      shown,
      (s) => {
        clearTimeout(soon);
        const have = reports().get(spanKey(s));
        if (have && (s[1] <= today() || Date.now() - have.to < 60_000)) return;
        soon = setTimeout(() => ask(s).catch(setError), 160);
      },
      { defer: true },
    ),
  );

  /** The report about what is shown; the last one while the next is on its way. */
  const report = createMemo<UsageReport | null>((was) => (reports().size ? reports().get(spanKey(shown())) ?? was : null), null);
  const late = () => !reports().has(spanKey(shown()));
  const r = report;
  const hours = (day: number) => reports().get(spanKey([day, day + 1]))?.by_hour;
  /** The one hour, or the days with use, of a time. */
  const rowsOf = (s: Span): DayUsage[] => {
    if (s[1] - s[0] < 1 - 1e-6) {
      const day = Math.floor(s[0] + 1e-6), key = `${dayKey(day)} ${String(Math.round((s[0] - day) * 24)).padStart(2, "0")}`;
      return hours(day)?.filter((h) => h.day === key) ?? [];
    }
    const rows: DayUsage[] = [];
    for (let d = Math.max(s[0], first()); d < Math.min(s[1], today() + 1); d++) {
      const x = days().get(dayKey(d));
      if (x) rows.push(x);
    }
    return rows;
  };
  /** What they add up to. */
  const totalsOf = (s: Span) => rowsOf(s).reduce((t, x) => addTotals(t, x.totals), ZERO);
  /** …and cost, in the words of the table by model. */
  const costIn = (t: UsageTotals, s: Span) => (costOf(t) == null && rowsOf(s).every((x) => x.models.every((m) => !m.totals.requests || freeLocal(m))) ? "Free" : costText(t));
  const total = createMemo(() => (whole() || late() ? totalsOf(shown()) : r()!.total));

  // ── the chart's numbers ──
  const value = createMemo(() => {
    const m = measure();
    pricing(), twoWays();
    return (u: UsageTotals) => valueOf(u, m);
  });
  const track = createMemo(() => trackOf(days().values(), value(), first(), today() + 1 - first()));
  const hourTrack = createMemo(() => {
    const day = win()[0], rows = win()[1] - day === 1 ? hours(day) : undefined;
    return rows && { day, track: trackOf(rows, value(), day, 24, HOUR) };
  });
  const plans = () => twoWays() && pricing() === "plans";
  const subs = () => r()?.subscriptions ?? [];
  /** Subscription cards: always with plans; else for their limits (servers that report them). */
  const subCards = () => (plans() ? subs() : subs().filter((s) => Array.isArray(s.limits)));
  const isSub = (m: ModelUsage) => m.billing === "subscription" || (!m.billing && subs().some((s) => s.provider === m.provider));
  const anyCost = createMemo(() => [...days().values()].some((d) => costOf(d.totals) != null));
  /** Models used without a price (the server's list when it sends one). */
  const unpriced = () => {
    const used = (r()?.by_model ?? []).filter((m) => m.totals.requests > 0);
    const list = r()?.unpriced;
    // (What it bills as `local` is never in that list.)
    return used.filter((m) => (list && m.billing !== "local" ? list.includes(keyOf(m)) : m.totals.cost_usd == null && !freeLocal(m)));
  };
  const overrides = () => (r()?.by_model ?? []).flatMap(m =>
    m.price && (m.price_origin?.source === "custom" || m.price_source === "custom") && !findModel(m)?.facts
      ? [{ model: keyOf(m), price: m.price }] : []);
  createEffect(() => {
    if (measure() === "cost" && whole() && !anyCost()) setMeasure("tokens");
  });
  const oldServer = () => {
    const e = error();
    return e instanceof RpcError && (e.code === "bad_request" || e.code === "not_found") && /unknown|variant|method/i.test(e.message);
  };

  const periodLabel = () => {
    const x = pick() ? null : range();
    if (!x) return whenText(shown(), today());
    return x === "1d" ? "today" : x === "1y" ? "in the last year" : x === "3m" ? "in the last 3 months" : `in the last ${plural(x === "all" ? today() + 1 - first() : win()[1] - win()[0], "day", "days")}`;
  };
  /** A plan's share of the time shown, from the first use on. */
  const planCost = (s: SubscriptionInfo) =>
    s.monthly_usd == null ? 0 : (s.monthly_usd * Math.max(0, Math.min(now(), instantOf(shown()[1])) - instantOf(Math.max(first(), shown()[0])))) / MONTH_MS;
  const planTotal = () => subs().reduce((sum, s) => sum + planCost(s), 0);
  const costKpi = () => {
    const t = total();
    const used = (r()?.by_model ?? []).filter((m) => m.totals.requests > 0);
    if (used.length && used.every(freeLocal)) return { label: "Cost", value: "Free", sub: OWN };
    if (!twoWays())
      return { label: "Estimated cost", value: costText(t), sub: t.cost_usd == null ? (t.requests ? "No known prices" : undefined) : unpriced().length ? "Known prices only" : undefined };
    if (pricing() === "api")
      return { label: "At API prices", value: costText(t), sub: costOf(t) == null ? (t.requests ? "No known prices" : undefined) : unpriced().length ? "Known prices only" : "Estimated" };
    const billed = t.cost_usd ?? 0;
    const unset = subs().some(x => x.monthly_usd == null);
    const known = t.cost_usd != null || subs().some(x => x.monthly_usd != null);
    return {
      label: "Estimated total",
      value: known ? money(planTotal() + billed) : "Unknown",
      sub: unset ? "Some plan prices unknown" : unpriced().length ? "Known prices only" : !subs().length ? "Billed per token" : `${money(planTotal())} for plans${t.cost_usd != null ? ` + ${money(billed)} per token` : ""}`,
    };
  };

  /** What the chart counts, in words. */
  const what = () => (measure() === "tokens" ? "Tokens" : measure() === "requests" ? "Requests" : plans() ? "Billed per token" : twoWays() ? "Cost at API prices" : "Estimated cost");
  const word = (v: number) => (measure() === "cost" ? (plans() ? "billed per token" : twoWays() ? "at API prices" : "estimated") : v === 1 ? measure().slice(0, -1) : measure());

  return (
    <div class="stack usage ux-model-usage" classList={{ refreshing: late() && !!r() }}>
      <div class="usage-bar" id="usage-estimates" tabIndex={-1} role="group" aria-label="Time shown">
        <div class="segmented usage-ranges" role="radiogroup" aria-label="Time">
          <For each={RANGES}>
            {(x) => (
              <button type="button" role="radio" aria-checked={range() === x.value} aria-label={x.name} classList={{ active: range() === x.value }} onClick={() => choose(x.value)}>
                {x.label}
              </button>
            )}
          </For>
        </div>
        <button type="button" class="icon-btn" classList={{ spin: loading() }} aria-label="Refresh" data-tip="Refresh" disabled={loading()} onClick={() => void load(true)}>
          <Icon name="refresh" size={16} />
        </button>
      </div>

      <Show when={error() && r()}><p class="setting-help" role="status">Could not refresh usage. Showing the last report.</p></Show>
      <Show when={error() && !r()}>
        <div class="empty-state">
          <span class="empty-icon">
            <Icon name={oldServer() ? "server" : "alertCircle"} size={20} />
          </span>
          <p>{oldServer() ? "This server doesn't keep usage stats yet. Update Tessera on it to see them." : errorMessage(error())}</p>
        </div>
      </Show>

      <Show when={!r() && !error()}>
        <div class="empty-state">
          <span class="usage-spinner" aria-busy="true" />
        </div>
      </Show>

      <Show when={r()}>
        {(rep) => (
          <>
            <Show
              when={days().size}
              fallback={
                <div class="empty-state">
                  <span class="empty-icon"><Icon name="gauge" size={20} /></span>
                  <p>No model requests yet.</p>
                </div>
              }
            >
              <div class="card usage-card usage-chart">
                <UsageChart
                  track={track()}
                  hours={(day) => (hourTrack()?.day === day ? hourTrack()!.track : undefined)}
                  hourly={hourly()}
                  first={first()}
                  today={today()}
                  win={win()}
                  pick={pick()}
                  back={trail().length > 0}
                  text={(v) => fmtMeasure(v, measure())}
                  word={word}
                  what={what()}
                  byModel={stacked()}
                  name={(key) => nameOf({ provider: key.slice(0, key.indexOf("/")), model: key.slice(key.indexOf("/") + 1) })}
                  onWin={show}
                  onPick={setPick}
                  onOpen={lookInside}
                  onBack={back}
                  totals={totalsOf}
                  columns={[
                    { head: "Requests", cell: (t) => fmtInt(t.requests) },
                    { head: "Tokens", cell: (t) => fmtTokens(tokensOf(t)), title: (t) => fmtInt(tokensOf(t)) },
                    { head: costHead(), cell: costIn },
                  ]}
                >
                  <div class="usage-chart-bar">
                    <Segmented
                      value={measure()}
                      options={[
                        { value: "tokens", label: "Tokens" },
                        { value: "requests", label: "Requests" },
                        ...(anyCost() ? [{ value: "cost" as const, label: "Cost" }] : []),
                      ]}
                      onChange={setMeasure}
                      label="Show"
                    />
                    <label class="usage-stack-toggle">
                      <span>By model</span>
                      <Toggle checked={stacked()} onChange={setStacked} label="Stack by model" />
                    </label>
                  </div>
                </UsageChart>
              </div>
            </Show>

            <div class="usage-prices-bar">
              <Show when={twoWays()}>
                <Segmented
                  value={pricing()}
                  options={[
                    { value: "api", label: "API prices" },
                    { value: "plans", label: "Subscription" },
                  ]}
                  onChange={setPricing}
                  label="Pricing"
                  class="usage-pricing"
                />
              </Show>
              <Show when={checked()}>{at => <span class="usage-checked">Checked {whenIn(at(), true)}</span>}</Show>
            </div>

            <div class="usage-kpis" role="group" aria-label={`Totals ${periodLabel()}`}>
              <Kpi label="Requests" value={fmtInt(total().requests)} />
              <Kpi label="Tokens in" value={fmtTokens(total().input)} exact={total().input} />
              <Kpi label="Tokens out" value={fmtTokens(total().output)} exact={total().output} />
              <Kpi
                label="Cache read · write"
                value={`${fmtTokens(total().cache_read)} · ${fmtTokens(total().cache_write)}`}
                title={`${fmtInt(total().cache_read)} read from the cache, ${fmtInt(total().cache_write)} written to it`}
              />
              <Kpi label="All tokens" value={fmtTokens(tokensOf(total()))} exact={tokensOf(total())} sub="In, out and cache" />
              <Kpi label={costKpi().label} value={costKpi().value} sub={costKpi().sub}
                note={(twoWays() && !plans() && total().api_cost_usd != null ? total().api_fast_price_fallback : total().cost_fast_price_fallback) ? FAST_ESTIMATE : undefined} />
            </div>

            <Show when={unpriced().length || overrides().length}>
              <UnpricedNote models={unpriced().map(keyOf)} overrides={overrides()} onSaved={() => void load(true)} />
            </Show>

            <Show when={subCards().length} fallback={<Show when={plans()}>{<NoSubscriptions />}</Show>}>
              <div class="usage-subs" id="usage-plan-limits" tabIndex={-1} role="group" aria-label="Subscription plan estimates and limits">
                <For each={subCards()}>
                  {(s) => (
                    <SubscriptionCard
                      sub={s}
                      planCost={planCost(s)}
                      periodLabel={periodLabel()}
                      plans={plans()}
                      now={now()}
                      onSaved={() => void load(true)}
                    />
                  )}
                </For>
              </div>
            </Show>

            <Show when={rep().total.requests > 0}>
              <details class="ux-usage-breakdown">
                <summary class="setting-title">Breakdown by activity<Unfold /></summary>
                <KindBreakdown report={rep()} />
              </details>
            </Show>

            <p class="usage-note">
              <Icon name="info" size={13} />
              <span>Costs are estimates, not a bill. API prices show what the same use would cost per token. A plan's monthly price is spread over the time shown.</span>
            </p>

            <Show when={rep().total.requests > 0}>
              <div class="card usage-card">
                <div class="setting-title">By model</div>
                <div class="setting-help">API rates per million tokens. Select a model for cache rates and source.</div>
                <div class="usage-table-wrap usage-model-scroll" role="region" aria-label="Usage by model" tabIndex={0}>
                  <table class="usage-table usage-table-models" role="table">
                    <thead role="rowgroup">
                      <tr role="row">
                        <th scope="col" role="columnheader">Model</th>
                        <th scope="col" role="columnheader">Requests</th>
                        <th scope="col" role="columnheader">Input</th>
                        <th scope="col" role="columnheader">Output</th>
                        <th scope="col" role="columnheader">Cache read</th>
                        <th scope="col" role="columnheader">Cache write</th>
                        <th scope="col" role="columnheader">{costHead()}</th>
                      </tr>
                    </thead>
                    <tbody role="rowgroup">
                      <For each={modelUsageRows(rep())}>
                        {(m) => (
                          <tr role="row">
                            <th scope="row" role="rowheader">
                              <details class="usage-rate-details" onToggle={e => {
                                // Only reveal the part just opened below the viewport. Never jump back up.
                                const row = e.currentTarget.closest("tr");
                                const body = row?.closest<HTMLElement>(".settings-body");
                                if (!e.currentTarget.open || !row || !body) return;
                                const rect = row.getBoundingClientRect(), pane = body.getBoundingClientRect();
                                if (rect.top >= pane.top && rect.top < pane.bottom && rect.bottom > pane.bottom)
                                  body.scrollTop += Math.min(rect.bottom - pane.bottom + 4, rect.top - pane.top);
                              }}>
                                <summary>
                                  <span class="usage-model-name">
                                    {nameOf(m)}{" "}
                                    <Show when={m.fast}>
                                      <span class="usage-model-fast"><Icon name="fast" size={12} /> Fast</span>
                                    </Show>
                                  </span>{" "}
                                  <span class="usage-model-provider">{providerOf(m.provider)?.name ?? PLAN_NAMES[m.provider] ?? m.provider}</span>
                                  <Show when={usagePriceText(m)} fallback={<Show when={!freeLocal(m)}><span class="usage-model-rate">Rate unavailable</span></Show>}>
                                    {(text) => <span class="usage-model-rate">{text()}</span>}
                                  </Show>
                                  <Unfold />
                                </summary>
                                <Show when={m.price}>
                                  {(rate) => <span class="usage-cache-rate">Cache read ${rate().cache_read ?? rate().input} · write ${rate().cache_write ?? rate().input}</span>}
                                </Show>
                                <span class="setting-help">{priceSource(m)}</span>
                              </details>
                            </th>
                            <td role="cell" data-label={m.totals.requests === 1 ? "request" : "requests"}>{fmtInt(m.totals.requests)}</td>
                            <td role="cell" data-label="Input" title={fmtInt(m.totals.input)}>{fmtTokens(m.totals.input)}</td>
                            <td role="cell" data-label="Output" title={fmtInt(m.totals.output)}>{fmtTokens(m.totals.output)}</td>
                            <td role="cell" data-label="Cache read" title={fmtInt(m.totals.cache_read)}>{fmtTokens(m.totals.cache_read)}</td>
                            <td role="cell" data-label="Cache write" title={fmtInt(m.totals.cache_write)}>{fmtTokens(m.totals.cache_write)}</td>
                            <Show when={plans() && isSub(m) && !m.fast} fallback={<td role="cell" data-label={costHead()} title={priceTip(m)}>{freeLocal(m) ? "Free" : costText(m.totals)}</td>}>
                              <td role="cell" data-label={costHead()} class="usage-in-plan" title={m.totals.api_cost_usd != null ? `${money(m.totals.api_cost_usd)} at API prices` : undefined}>
                                In plan
                              </td>
                            </Show>
                          </tr>
                        )}
                      </For>
                    </tbody>
                  </table>
                </div>
              </div>
            </Show>
          </>
        )}
      </Show>
    </div>
  );
}

/** The cost column's name in the tables. */
const costHead = () => (!twoWays() ? "Est. cost" : pricing() === "api" ? "API price" : "Billed");

function Kpi(props: { label: string; value: string; exact?: number; title?: string; sub?: string; note?: string }) {
  return (
    <div class="kpi" title={props.title ?? (props.exact !== undefined ? fmtInt(props.exact) : undefined)}>
      <div class="kpi-label">{props.label}</div>
      <div class="kpi-value">{props.value}</div>
      <Show when={props.sub}>
        <div class="kpi-sub">{props.sub}</div>
      </Show>
      <Show when={props.note}>
        <div class="kpi-sub">{props.note}</div>
      </Show>
    </div>
  );
}

/** Each kind's share of the tokens, with its requests and cost. */
function KindBreakdown(props: { report: UsageReport }) {
  const rows = createMemo(() => [...props.report.by_kind].filter((k) => k.totals.requests > 0).sort((a, b) => tokensOf(b.totals) - tokensOf(a.totals)));
  const max = () => Math.max(1, ...rows().map((k) => tokensOf(k.totals)));
  const total = () => Math.max(1, tokensOf(props.report.total));
  return (
    <ul class="usage-kinds">
      <For each={rows()}>
        {(k) => (
          <li class="usage-kind" title={KIND_HELP[k.kind] ?? ""}>
            <div class="usage-kind-line">
              <span class="usage-kind-name">{KIND_LABEL[k.kind] ?? k.kind}</span>
              <span class="usage-kind-value">
                <strong>{fmtTokens(tokensOf(k.totals))}</strong> {tokensOf(k.totals) === 1 ? "token" : "tokens"} · {plural(k.totals.requests, "request", "requests")}
                <Show when={k.totals.cost_usd != null}> · {costText(k.totals)}</Show>
              </span>
            </div>
            <div class="usage-kind-track" role="img" aria-label={`${Math.round((tokensOf(k.totals) / total()) * 100)}% of the tokens`}>
              <span class="usage-kind-fill" style={{ width: `${Math.max(0.6, (tokensOf(k.totals) / max()) * 100)}%` }} />
            </div>
          </li>
        )}
      </For>
    </ul>
  );
}
