// Only a real assistant fence reaches this part. Treat its JSON as data, not markup.
import { For, Show, createRoot } from "solid-js";
import { insert } from "solid-js/web";
import "../../styles/answer-visual.css";

type Dict = Record<string, unknown>;
const object = (x: unknown): x is Dict => x !== null && typeof x === "object" && !Array.isArray(x);
const number = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && Math.abs(x) <= 1e12;
const text = (x: unknown, max: number): x is string => typeof x === "string" && x.length <= max;
const strings = (x: Dict, limits: Record<string, number>) => Object.entries(limits).every(([k, max]) => x[k] === undefined || text(x[k], max));

function parse(src: string): unknown {
  if (src.length > 16_384) return null;
  // Bound even unknown fields before JSON.parse. Brackets in strings don't count.
  let depth = 0, quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted && c === "\\") i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted) {
      if ((c === "[" || c === "{") && ++depth > 5) return null;
      if (c === "]" || c === "}") depth--;
    }
  }
  try { return JSON.parse(src); } catch { return null; }
}

type Progress = { value: number; max?: number; target?: number; label?: string };
type Card = { title?: string; value: string | number; unit?: string; tone?: string; note?: string; progress?: Progress; left?: string; right?: string };
function isCard(x: unknown): x is Card {
  if (!object(x) || !(number(x.value) || (text(x.value, 40) && x.value.trim())) || !strings(x, { title: 64, unit: 12, tone: 7, note: 180, left: 64, right: 64 })) return false;
  const p = x.progress;
  return p === undefined || (object(p) && number(p.value) && (p.max === undefined || (number(p.max) && p.max > 0)) && (p.target === undefined || number(p.target)) && strings(p, { label: 64 }));
}

function Stat(props: { card: Card }) {
  const c = props.card;
  const tone = c.tone === "good" || c.tone === "warn" || c.tone === "bad" ? c.tone : "neutral";
  return <div class={`answer-stat ${tone}`}>
    <Show when={c.title}><div class="answer-label">{c.title}</div></Show>
    <div class="answer-value">{c.value}<Show when={c.unit}><small> {c.unit}</small></Show></div>
    <Show when={c.progress}>{(p) => {
      const max = p().max ?? 100;
      const percent = (n: number) => 100 * Math.min(1, Math.max(0, n / max));
      return <div class="answer-meter" role="progressbar" aria-label={p().label || c.title || "Progress"} aria-valuemin={0} aria-valuemax={max} aria-valuenow={Math.max(0, Math.min(max, p().value))} aria-valuetext={`${p().value} of ${max}${p().target === undefined ? "" : `, goal ${p().target}`}`}>
        <div style={{ width: `${percent(p().value)}%` }} />
        <Show when={p().target !== undefined}><i style={{ left: `${percent(p().target!)}%` }} /></Show>
      </div>;
    }}</Show>
    <Show when={c.left || c.right}><div class="answer-captions"><span>{c.left}</span><span>{c.right}</span></div></Show>
    <Show when={c.note}><div class="answer-label answer-note">{c.note}</div></Show>
  </div>;
}

type Chart = { type: "bar" | "hbar" | "line" | "area" | "donut"; title?: string; labels: string[]; series: { name?: string; data: number[] }[]; unit?: string; stacked?: boolean };
function isChart(x: unknown): x is Chart {
  if (!object(x) || !["bar", "hbar", "line", "area", "donut"].includes(x.type as string) || !strings(x, { title: 64, unit: 12 }) || (x.stacked !== undefined && typeof x.stacked !== "boolean")) return false;
  const { labels, series } = x;
  if (!Array.isArray(labels) || labels.length < 1 || labels.length > 24 || !labels.every((l) => text(l, 32))) return false;
  if (!Array.isArray(series) || series.length < 1 || series.length > 6 || !series.every((s) => object(s) && strings(s, { name: 40 }) && Array.isArray(s.data) && s.data.length === labels.length && s.data.every(number))) return false;
  return x.type !== "donut" || (series.length === 1 && series[0].data.every((v: number) => v >= 0) && series[0].data.some((v: number) => v > 0));
}

const colour = (i: number) => `var(--answer-c${i % 6 + 1})`;
const short = (s: string, n: number) => s.length > n ? `${s.slice(0, n - 1)}…` : s;
const format = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 5 });
const fmt = (n: number) => format.format(n);
const tickFormat = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 3 });
const tick = (n: number) => Math.abs(n) >= 1e5 || (n && Math.abs(n) < .001)
  ? Number(n.toPrecision(2)).toExponential()
  : tickFormat.format(n);
const pct = (n: number) => `${n}%`;

function Plot(props: { chart: Chart; summary: string }) {
  const c = props.chart;
  const n = c.labels.length;
  const unit = c.unit ? ` ${c.unit}` : "";
  const point = (i: number, j: number) => `${c.labels[i]}: ${c.series[j].name ? `${c.series[j].name} ` : ""}${c.series[j].data[i]}${unit}`;
  if (c.type === "donut") {
    const total = c.series[0].data.reduce((a, b) => a + b, 0);
    let start = 0;
    return <div class="answer-donut">
      <svg viewBox="0 0 180 180" role="img" aria-label={props.summary}>
        <For each={c.series[0].data}>{(v, i) => {
          const offset = start;
          const arc = 100 * v / total;
          start += arc;
          return <circle cx="90" cy="90" r="67" fill="none" stroke={colour(i())} stroke-width="22" pathLength="100" stroke-dasharray={`${arc} ${100 - arc}`} stroke-dashoffset={-offset} transform="rotate(-90 90 90)"><title>{point(i(), 0)}</title></circle>;
        }}</For>
      </svg>
      <div aria-hidden="true" class="answer-parts"><For each={c.labels}>{(l, i) => <span><i style={{ background: colour(i()) }} />{l}: {fmt(c.series[0].data[i()])}{unit}</span>}</For></div>
    </div>;
  }
  const hbar = c.type === "hbar";
  const bars = hbar || c.type === "bar";
  const stacked = !!c.stacked && (bars || c.type === "area");
  const pos = Array(n).fill(0), neg = Array(n).fill(0);
  let lo = 0, hi = 0;
  const bands = c.series.map((s) => s.data.map((v, i) => {
    const side = v < 0 ? neg : pos;
    const base = stacked ? side[i] : 0;
    const end = base + v;
    side[i] = end;
    lo = Math.min(lo, end); hi = Math.max(hi, end);
    return { base, end };
  }));
  // Keep text in CSS pixels. Only the coordinates of the plot expand with the column.
  const w = hbar ? 298 : Math.max(238, n * 46 + 72);
  const h = hbar ? Math.max(200, n * 34 + 40) : 218;
  const x0 = hbar ? 110 : 62, end = hbar ? 28 : 8, y0 = 12, y1 = h - 29;
  const ratio = (v: number) => (v - lo) / (hi - lo || 1);
  const y = (v: number) => y1 - ratio(v) * (y1 - y0);
  const x = (v: number) => ratio(v) * 100;
  const step = (hbar ? y1 - y0 : 100) / n;
  const center = (i: number) => (hbar ? y0 : 0) + (i + .5) * step;
  const size = step * .84 / (stacked ? 1 : c.series.length);
  const ticks = hi === lo ? [0] : Array.from({ length: 5 }, (_, i) => lo + (hi - lo) * i / 4);
  return <div class="answer-plot">
    <div class="answer-axis-layout" style={{ "min-width": `${w}px`, "padding-right": `${end}px` }}>
      <svg width={x0} height={h} aria-hidden="true">
        <Show when={!hbar}>
          <For each={ticks}>{(v) => <text x={x0 - 8} y={y(v)} text-anchor="end" dominant-baseline="central">{tick(v)}</text>}</For>
        </Show>
        <Show when={hbar}>
          <For each={c.labels}>{(l, i) => <text x={x0 - 8} y={center(i())} text-anchor="end" dominant-baseline="central">{short(l, 12)}<title>{l}</title></text>}</For>
        </Show>
      </svg>
      <svg role="img" aria-label={props.summary} height={h} class="answer-drawing">
        <For each={ticks}>{(v) => hbar
          ? <g><line x1={pct(x(v))} x2={pct(x(v))} y1={y0} y2={y1} /><text x={pct(x(v))} y={h - 9} text-anchor="middle">{tick(v)}</text></g>
          : <line x1="0" x2="100%" y1={y(v)} y2={y(v)} />}
        </For>
        <For each={bands}>{(band, j) => {
          const path = band.map((b, i) => `${center(i)},${y(b.end)}`).join(" ");
          return <g style={{ color: colour(j()) }}>
            <Show when={!bars}>
              <svg width="100%" height={h} viewBox={`0 0 100 ${h}`} preserveAspectRatio="none">
                <Show when={c.type === "area"}><polygon points={`${path} ${band.map((b, i) => `${center(i)},${y(b.base)}`).reverse().join(" ")}`} fill="currentColor" opacity=".2" /></Show>
                <polyline points={path} fill="none" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke" />
              </svg>
            </Show>
            <For each={band}>{(b, i) => {
              const p = center(i()) - step * .42 + (stacked ? 0 : j() * size);
              return bars ? (hbar
                ? <rect x={pct(Math.min(x(b.base), x(b.end)))} y={p} width={pct(Math.abs(x(b.end) - x(b.base)))} height={size} fill="currentColor"><title>{point(i(), j())}</title></rect>
                : <rect x={pct(p)} y={Math.min(y(b.base), y(b.end))} width={pct(size)} height={Math.abs(y(b.end) - y(b.base))} fill="currentColor"><title>{point(i(), j())}</title></rect>)
                : <circle cx={pct(center(i()))} cy={y(b.end)} r="3" fill="currentColor"><title>{point(i(), j())}</title></circle>;
            }}</For>
          </g>;
        }}</For>
        <Show when={!hbar}>
          <For each={c.labels}>{(l, i) => <text x={pct(center(i()))} y={h - 7} text-anchor="middle">{short(l, 6)}<title>{l}</title></text>}</For>
        </Show>
      </svg>
    </div>
  </div>;
}

function Graph(props: { chart: Chart }) {
  const c = props.chart;
  const summary = `${c.title || `${c.type} chart`}${c.unit ? ` (${c.unit})` : ""}. ${c.series.map((s, j) => `${s.name || `Series ${j + 1}`}: ${c.labels.map((l, i) => `${l} ${s.data[i]}`).join(", ")}`).join(". ")}`;
  return <div class="answer-graph">
    <Show when={c.title || c.unit}><div class="answer-chart-title"><strong>{c.title}</strong><span>{c.unit}</span></div></Show>
    <Plot chart={c} summary={summary} />
    <Show when={c.type !== "donut" && (c.series.length > 1 || c.series[0].name)}>
      <div class="answer-legend" aria-hidden="true"><For each={c.series}>{(s, i) => <span><i style={{ background: colour(i()) }} />{s.name || `Series ${i() + 1}`}</span>}</For></div>
    </Show>
  </div>;
}

const emptyCard: Card = { value: "\u00a0" };

function drawCards(el: HTMLElement, cards: (Card | null)[]) {
  createRoot((dispose) => {
    insert(el, <div class="answer-grid"><For each={cards}>{(card) => <Stat card={card ?? emptyCard} />}</For></div>);
    dispose();
  });
}

const preview = new WeakMap<HTMLElement, string>();

/** Reserve one cell per array object seen so far, ignoring brackets in strings and nested fields. */
function reserveCards(el: HTMLElement, src: string) {
  if (src.length > 16_384) return;
  const body = src.trimStart();
  const array = body[0] === "[";
  if (!array && body && body[0] !== "{") return;
  const cards: (Card | null)[] = [];
  const base = array ? 1 : 0;
  let depth = base, quoted = false, start = -1, complete = 0;
  for (let i = base; i < body.length; i++) {
    const ch = body[i];
    if (quoted && ch === "\\") i++;
    else if (ch === '"') quoted = !quoted;
    else if (!quoted && (ch === "{" || ch === "[")) {
      if (depth === base && ch === "{") {
        if (cards.length === 4) break;
        start = i;
        cards.push(null);
      }
      if (++depth > 5) return;
    } else if (!quoted && (ch === "}" || ch === "]")) {
      if (--depth < base) break;
      if (depth === base && start >= 0) {
        const item = parse(body.slice(start, i + 1));
        if (isCard(item)) cards[cards.length - 1] = item;
        complete = i + 1;
        start = -1;
      }
    }
  }
  // Once complete, use the real card's geometry, including any wrapped captions.
  // The busy slot hides this content from sight and assistive technology.
  const key = `${cards.length}:${body.slice(0, complete)}`;
  if (preview.get(el) !== key) {
    preview.set(el, key);
    el.replaceChildren();
    drawCards(el, cards.length ? cards : [null]);
  }
}

function drawChart(el: HTMLElement, chart: Chart) {
  createRoot((dispose) => { insert(el, <Graph chart={chart} />); dispose(); });
}

export function reserveShape(el: HTMLElement, kind: string, src: string) {
  if (kind === "card") reserveCards(el, src);
  else if (src.length <= 16_384) {
    const body = src.trimEnd();
    if (!body.endsWith("}") || preview.get(el) === body) return;
    const chart = parse(body);
    if (!isChart(chart)) return;
    preview.set(el, body);
    el.replaceChildren();
    drawChart(el, chart);
  }
}

export function drawVisual(el: HTMLElement, kind: string, src: string): boolean {
  const value = parse(src);
  const cards = kind === "card" ? (Array.isArray(value) ? value : [value]) : [];
  // These are static, owned by the Markdown slot's DOM (including during hand-off).
  if (cards.length > 0 && cards.length <= 4 && cards.every(isCard)) {
    drawCards(el, cards);
  } else if (kind === "chart" && isChart(value)) {
    drawChart(el, value);
  } else return false;
  return true;
}
