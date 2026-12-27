// Only a real assistant fence reaches this part. Treat its JSON as data, not markup.
import { For, Show, createRoot, createSignal, onMount } from "solid-js";
import { insert, render } from "solid-js/web";
import { Enlarge, FigureView, fillView } from "../board/FullView";
import "../../styles/answer-visual.css";
import { number, object, parse, strings, text } from "./answerData";
import { drawCalc } from "./AnswerCalc";
import { drawDiagram } from "./AnswerDiagram";
import { drawStatus } from "./AnswerStatus";
import { saveBlob } from "../../lib/files";
import { fadesAside } from "../../lib/markdown";
import { toastError } from "../../lib/ui";
import { Icon } from "../icons";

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
    <div class="answer-value" classList={{ long: String(c.value).length > 12 }}>{c.value}<Show when={c.unit}><small> {c.unit}</small></Show></div>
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
const seriesName = (s: Chart["series"][number], i: number) => s.name || `Series ${i + 1}`;
const tickFormat = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 3 });
const compact = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 3, notation: "compact" });
const tick = (n: number) => n && Math.abs(n) < .001 ? Number(n.toPrecision(2)).toExponential() : (Math.abs(n) < 1e4 ? tickFormat : compact).format(n);
const pct = (n: number) => `${n}%`;

/** The marks of an axis: steps of 1, 2 or 5 (times ten), at most `most` of them on one side of zero, the ends included. */
export function axisMarks(lo: number, hi: number, most: number, whole: boolean): number[] {
  if (hi === lo) return [0];
  const rough = (hi - lo) / most;
  const ten = 10 ** Math.floor(Math.log10(rough));
  let step = ten * [1, 2, 5, 10].find((m) => m * ten >= rough * .9999)!;
  if (whole) step = Math.max(1, step);
  const from = Math.floor(lo / step + 1e-9), to = Math.ceil(hi / step - 1e-9);
  return Array.from({ length: to - from + 1 }, (_, i) => Number(((from + i) * step).toPrecision(12)));
}

const moneyRing = (c: Chart) => c.type === "donut" && /^[€$£¥]$/.test(c.unit ?? "");

function Plot(props: { chart: Chart; summary: string }) {
  const c = props.chart;
  const n = c.labels.length;
  const unit = c.unit ? ` ${c.unit}` : "";
  const point = (i: number, j: number) => `${c.labels[i]}: ${seriesName(c.series[j], j)} ${c.series[j].data[i]}${unit}`;
  if (c.type === "donut") {
    const amounts = c.series[0].data;
    const total = amounts.reduce((a, b) => a + b, 0);
    // Prefix explicit currency symbols only. Other values stay exactly as given.
    const currency = moneyRing(c) ? c.unit : undefined;
    const display = (v: number) => currency ? currency + v.toLocaleString("en-US", { maximumSignificantDigits: 17 }) : String(v);
    // Name the whole only when the sum is exact. Never show a rounded or floating-point total.
    const whole = !amounts.every(Number.isInteger) ? "" : currency ? display(total) : `${total}${unit}`;
    const share = (v: number) => {
      const p = 100 * v / total;
      return !v ? "0%" : p < 1 ? "<1%" : p > 99 && p < 100 ? ">99%" : `${Math.round(p)}%`;
    };
    // A hairline of ground between parts. Slivers keep at least half their arc.
    const gap = amounts.filter((v) => v > 0).length > 1 ? .6 : 0;
    let start = 0;
    return <div class="answer-donut">
      {/* Cropped to the ring's ink (radius 73, stroke 14), so it starts on the answer's edge. */}
      <svg viewBox="10 10 160 160" role="img" aria-label={props.summary}>
        <For each={amounts}>{(v, i) => {
          const arc = 100 * (v / total);
          const drawn = Math.max(arc - gap, arc / 2);
          const offset = start + (arc - drawn) / 2;
          start += arc;
          return <circle cx="90" cy="90" r="73" fill="none" stroke={colour(i())} stroke-width="14" pathLength="100" stroke-dasharray={`${drawn} ${100 - drawn}`} stroke-dashoffset={-offset} transform="rotate(-90 90 90)"><title>{point(i(), 0)}</title></circle>;
        }}</For>
        <Show when={whole && whole.length <= 9}>
          <text class="answer-whole-label" x="90" y="73" text-anchor="middle" dominant-baseline="central">Total</text>
          <text x="90" y="96" text-anchor="middle" dominant-baseline="central">{whole}</text>
        </Show>
      </svg>
      <div aria-hidden="true" class="answer-parts"><For each={c.labels}>{(l, i) =>
        <div><i style={{ background: colour(i()) }} /><span>{l}</span><span class="answer-part-value">{display(amounts[i()])}</span><span class="answer-share">{share(amounts[i()])}</span></div>
      }</For></div>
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
  const marks = axisMarks(lo, hi, hbar ? 3 : 5, c.series.every((s) => s.data.every(Number.isInteger)));
  const axis = marks.map(tick);
  const chars = (words: string[]) => Math.max(...words.map((w) => w.length));
  lo = marks[0]; hi = marks.at(-1)!;
  // The drawing stretches with its box, in both directions: only its letters have a size (the text's, see
  // answer-visual.css), and what they need is counted in it.
  const values = bars && c.series.length === 1 && chars(c.series[0].data.map(String)) <= 7;
  const digits = values ? chars(c.series[0].data.map(String)) * .58 : 0;
  const names = chars(c.labels);
  const at = {
    left: hbar ? `min(${names * .57}em + 12px, var(--most-name))` : `calc(${chars(axis) * .58}em + 10px)`,
    right: hbar ? `max(${digits}em + 8px, ${chars(axis) * .31}em)` : "8px",
    top: values && !hbar ? "calc(1.3em + 5px)" : "12px",
    under: values && !hbar && lo < 0 ? "1.15em" : "0px",
  };
  const height = hbar ? `max(124px, ${n} * (1.08em + 20px) + 3.08em)` : "calc(2.7em + 183px)";
  // Bars and gaps get thinner until all fit. Only what would be a hairline then is pushed sideways.
  const thin = bars ? Math.max(10, (stacked ? 1 : c.series.length) * 5 + 3) : 10;
  const ratio = (v: number) => 100 * (v - lo) / (hi - lo || 1);
  const y = (v: number) => 100 - ratio(v);
  const step = 100 / n;
  const center = (i: number) => (i + .5) * step;
  const group = Math.min(step * (hbar || c.series.length > 1 && !stacked ? .74 : .62), hbar ? 34 : 22);
  const size = group / (stacked ? 1 : c.series.length);
  let layout!: HTMLElement, area!: HTMLDivElement, readout!: HTMLDivElement, picked = -1;
  /** One column is the one, the others step back; its numbers stand beside it unless they are on the bar already. */
  const show = (index: number) => {
    picked = index;
    const plot = layout.parentElement!;
    plot.classList.toggle("picked", index >= 0);
    layout.querySelectorAll<HTMLElement>("[data-at]").forEach((e) => e.classList.toggle("on", e.dataset.at === String(index)));
    readout.hidden = index < 0 || (values && !plot.classList.contains("tight"));
    if (readout.hidden) return;
    readout.querySelector("strong")!.textContent = c.labels[index];
    readout.querySelectorAll("b").forEach((v, j) => v.textContent = `${c.series[j].data[index]}${unit === " %" ? "%" : unit}`);
    const w = area.clientWidth, h = area.clientHeight, own = readout.offsetWidth, top = Math.max(...bands.map((b) => b[index].end));
    const column = (hbar ? ratio(top) : center(index)) * w / 100, half = hbar ? 8 : group * w / 200 + 8;
    const left = column + half + own <= w + 8 ? column + half : column - half - own;
    // In the middle of a narrow drawing it stands over the axis' numbers rather than over its own column.
    const least = -area.offsetLeft, most = layout.clientWidth - area.offsetLeft - own;
    const above = hbar ? center(index) * h / 100 - readout.offsetHeight / 2 : y(top) * h / 100;
    readout.style.left = `${Math.max(least, Math.min(most, left))}px`;
    readout.style.top = `${Math.max(0, Math.min(h - readout.offsetHeight, above))}px`;
  };
  const under = (event: MouseEvent) => {
    const box = area.getBoundingClientRect();
    const index = Math.floor(n * (hbar ? (event.clientY - box.top) / box.height : (event.clientX - box.left) / box.width));
    return index < n ? index : -1;
  };
  // A finger's tap picks a column and it stays (one that scrolls past picks nothing); a mouse only points.
  const finger = (event: Event) => (event as PointerEvent).pointerType === "touch";
  // (Said when it is pressed: not every engine says it of the click.) After a finger the engine goes on believing in
  // a mouse where it was, and tells of it whenever the page changes: only one that moves is one.
  let touched = false;
  const points = (e: PointerEvent) => {
    if (e.movementX || e.movementY) touched = finger(e);
    return !touched && !finger(e);
  };
  const tap = (event: MouseEvent) => {
    const index = under(event);
    show(touched && index === picked ? -1 : index);
    if (touched && picked >= 0) document.addEventListener("pointerdown", (e) => { if (!layout.contains(e.target as Node)) show(-1); }, { capture: true, once: true });
  };
  layout = <div class="answer-axis-layout" classList={{ across: hbar }} onPointerDown={(e) => { touched = finger(e); }} onPointerMove={(e) => { if (points(e)) show(under(e)); }} onClick={tap} on:pointerleave={(e: PointerEvent) => { if (points(e)) show(-1); }} style={{
    height, "--left": at.left, "--right": at.right, "--top": at.top, "--under": at.under,
    "min-width": hbar ? undefined : `calc(var(--left) + var(--right) + ${n * thin}px)`,
  }}>
    <div class="answer-categories" aria-hidden="true">
      <For each={c.labels}>{(l, i) => <span title={l} data-at={i()}>{l}</span>}</For>
    </div>
    <div class="answer-area" ref={area}>
      <svg role="img" aria-label={props.summary} width="100%" height="100%" class="answer-drawing">
        <For each={marks}>{(v, i) => hbar
          ? <g><line x1={pct(ratio(v))} x2={pct(ratio(v))} y1="0" y2="100%" /><text x={pct(ratio(v))} y="100%" dy="1.54em" text-anchor="middle">{axis[i()]}</text></g>
          : <g><line x1="0" x2="100%" y1={pct(y(v))} y2={pct(y(v))} /><text x="-8" y={pct(y(v))} text-anchor="end" dominant-baseline="central">{axis[i()]}</text></g>}
        </For>
        {hbar ? <line class="answer-zero" x1={pct(ratio(0))} x2={pct(ratio(0))} y1="0" y2="100%" />
          : <line class="answer-zero" x1="0" x2="100%" y1={pct(y(0))} y2={pct(y(0))} />}
        <Show when={!bars}><For each={c.labels}>{(_, i) => <line class="answer-guide" data-at={i()} x1={pct(center(i()))} x2={pct(center(i()))} y1="0" y2="100%" />}</For></Show>
        <For each={bands}>{(band, j) => {
          const path = band.map((b, i) => `${center(i)},${y(b.end)}`).join(" ");
          return <g style={{ color: colour(j()) }}>
            <Show when={!bars}>
              <svg width="100%" height="100%" viewBox="0 0 100 100" preserveAspectRatio="none">
                <Show when={c.type === "area"}><polygon points={`${path} ${band.map((b, i) => `${center(i)},${y(b.base)}`).reverse().join(" ")}`} fill="currentColor" opacity=".2" /></Show>
                <polyline points={path} fill="none" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke" />
              </svg>
            </Show>
            <For each={band}>{(b, i) => {
              const p = center(i()) - group / 2 + (stacked ? 0 : j() * size);
              return bars ? (hbar
                ? <rect data-at={i()} x={pct(Math.min(ratio(b.base), ratio(b.end)))} y={pct(p)} width={pct(Math.abs(ratio(b.end) - ratio(b.base)))} height={pct(size)} rx={stacked ? 0 : 2} fill="currentColor" />
                : <rect data-at={i()} x={pct(p)} y={pct(Math.min(y(b.base), y(b.end)))} width={pct(size)} height={pct(Math.abs(y(b.end) - y(b.base)))} rx={stacked ? 0 : 2} fill="currentColor" />)
                : <circle data-at={i()} cx={pct(center(i()))} cy={pct(y(b.end))} r="3" fill="currentColor" />;
            }}</For>
          </g>;
        }}</For>
        <Show when={values}>
          <For each={c.series[0].data}>{(v, i) => hbar
            ? <text class="answer-bar-value" data-at={i()} x={pct(ratio(Math.max(0, v)))} dx="6" y={pct(center(i()))} dominant-baseline="central">{v}</text>
            : <text class="answer-bar-value" data-at={i()} x={pct(center(i()))} y={pct(y(v))} dy={v < 0 ? "1.15em" : "-6"} text-anchor="middle">{v}</text>}</For>
        </Show>
      </svg>
      <div class="answer-readout" ref={readout} hidden aria-hidden="true">
        <strong />
        <For each={c.series}>{(s, j) => <span><i style={{ background: colour(j()) }} />{s.name || (c.series.length > 1 ? seriesName(s, j()) : "")}<b /></span>}</For>
      </div>
    </div>
  </div> as HTMLElement;
  // Letters don't stretch: names that don't fit beside each other take a second row or leave some out,
  // and numbers that don't fit on their bars stay away.
  fitted.set(layout, () => {
    const box = layout.querySelector<HTMLElement>(".answer-categories")!, room = box.clientWidth / n;
    if (hbar || !room) return;
    const { fontFamily, fontSize } = getComputedStyle(box);
    layout.parentElement!.classList.toggle("tight", digits * parseFloat(fontSize) + 4 > room);
    pen ??= document.createElement("canvas").getContext("2d")!;
    pen.font = `${fontSize} ${fontFamily}`;
    const wide = (words: string[]) => words.map((w) => pen!.measureText(w).width + 3);
    const widths = wide(c.labels), widest = Math.max(...widths);
    const rows = n <= 8 && widest > room && Math.max(...wide(c.labels.flatMap((l) => l.split(" ")))) <= room;
    // A few names are cut rather than left out. Days, months and years say by their neighbours which one it is.
    const every = rows || (n <= 8 && (widest <= room || !headOf(c.labels))) ? 1 : [1, 2, 3, 4, 6, 8, 12].find((m) => widest + 4 <= m * room) ?? 24;
    layout.classList.toggle("two-rows", rows);
    layout.classList.toggle("some-names", every > 1);
    [...box.children].forEach((e, i) => { (e as HTMLElement).style.visibility = i % every || (every > 1 && widths[i] / 2 > (n - i - .5) * room + 8) ? "hidden" : ""; });
  });
  sizes.observe(layout);
  return <div class="answer-plot" style={{ "--most": hbar ? `${n * 72 + 40}px` : undefined }}>{layout}</div>;
}

let pen: CanvasRenderingContext2D | undefined;
/** What a drawing does when its box has a new size: once before it is first seen, then with the column and in full view. */
const fitted = new WeakMap<Element, () => void>();
const sizes = new ResizeObserver((all) => all.forEach((e) => fitted.get(e.target)?.()));

const DAYS = /^(mon|tue|tues|wed|wednes|thu|thur|thurs|fri|sat|satur|sun)(day)?$/i, MONTHS = /^(jan|january|feb|february|march|april|june|july|august|(mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)(tember|ober|ember)?)$/i, YEARS = /^(19|20)\d\d$/;
/** What the names under the columns are, where that is plain; else the numbers' table has no head there. */
const headOf = (labels: string[]) => ([["Day", DAYS], ["Month", MONTHS], ["Year", YEARS]] as const).find(([, is]) => labels.every((l) => is.test(l)))?.[0];

function Graph(props: { chart: Chart }) {
  const c = props.chart;
  const title = `${c.title || `${c.type} chart`}${c.unit ? ` (${c.unit})` : ""}`;
  const summary = `${title}. ${c.series.map((s, j) => `${seriesName(s, j)}: ${c.labels.map((l, i) => `${l} ${s.data[i]}`).join(", ")}`).join(". ")}`;
  return <div class="answer-graph">
    <Show when={c.title || (c.unit && !moneyRing(c))}>
      <div class="answer-chart-title"><strong>{c.title}<Show when={c.unit && !moneyRing(c)}><span>{c.title ? ` (${c.unit})` : c.unit}</span></Show></strong></div>
    </Show>
    <Plot chart={c} summary={summary} />
    {/* A ring's legend already lists every exact value. A table would repeat it. */}
    <Show when={c.type !== "donut"}><details class="answer-data" on:toggle={(e: Event) => { const d = e.currentTarget as HTMLDetailsElement; d.firstElementChild!.ariaExpanded = String(d.open); }}>
      {/* (aria-expanded: the chat keeps what was pressed in its place while the numbers open under it.) */}
      <summary aria-expanded="false">
        <span class="answer-legend" aria-hidden="true">
          <For each={c.series}>{(s, i) => <Show when={s.name || c.series.length > 1}>
            <span><i style={{ background: colour(i()) }} />{seriesName(s, i())}</span>
          </Show>}</For>
        </span>
        <span class="answer-toggle">Data table</span>
      </summary>
      <div class="table-wrap" tabIndex={0} role="region" aria-label="Chart data">
        <table ref={fadesAside} aria-label={title}>
          <thead><tr>
            <Show when={headOf(c.labels)} fallback={<td />}>{(head) => <th scope="col">{head()}</th>}</Show>
            <For each={c.series}>{(s, i) => <th scope="col">{s.name || c.series.length > 1 ? `${seriesName(s, i())}${c.unit ? ` (${c.unit})` : ""}` : c.unit || "Value"}</th>}</For>
          </tr></thead>
          <tbody><For each={c.labels}>{(label, i) => <tr>
            <th scope="row">{label}</th>
            <For each={c.series}>{s => <td>{s.data[i()]}</td>}</For>
          </tr>}</For></tbody>
        </table>
      </div>
    </details></Show>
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
    addOpener(el);
  }
}

function drawChart(el: HTMLElement, chart: Chart) {
  createRoot((dispose) => { insert(el, <Graph chart={chart} />); dispose(); });
}

/** Each returns false, leaving `el` untouched, when the data isn't a valid block of its kind. */
const whole: Record<string, (el: HTMLElement, value: unknown) => boolean> = {
  chart: (el, value) => isChart(value) && (drawChart(el, value), true),
  diagram: drawDiagram,
  calc: drawCalc,
  status: drawStatus,
};

export function reserveShape(el: HTMLElement, kind: string, src: string) {
  if (kind === "card") reserveCards(el, src);
  else if (src.length <= 16_384 && whole[kind]) {
    const body = src.trimEnd();
    if (!body.endsWith("}") || preview.get(el) === body) return;
    // Draw apart first: a block that isn't valid yet must not clear what is shown.
    const next = document.createElement("div");
    if (!whole[kind](next, parse(body))) return;
    preview.set(el, body);
    el.replaceChildren(...next.childNodes);
    addOpener(el);
  }
}

export function drawVisual(el: HTMLElement, kind: string, src: string): boolean {
  const value = parse(src);
  const cards = kind === "card" ? (Array.isArray(value) ? value : [value]) : [];
  // These are static, owned by the Markdown slot's DOM (including during hand-off).
  if (cards.length > 0 && cards.length <= 4 && cards.every(isCard)) {
    drawCards(el, cards);
  } else if (!whole[kind]?.(el, value)) return false;
  // Native drawings size to their contents, even in the middle of an answer.
  // TranscriptScroll already holds the reader's paragraph through this resize.
  el.classList.remove("waiting");
  addOpener(el);
  return true;
}

// Reserve the title action even before a streaming fence closes. It can
// change where a caption wraps, especially on a folded phone's small screen.
function addOpener(el: HTMLElement) {
  const head = el.querySelector(".answer-chart-title") ?? el.insertBefore(document.createElement("div"), el.firstChild);
  head.classList.add("answer-chart-title");
  createRoot(dispose => {
    insert(head, <Enlarge open={anchor => enlarge(el, anchor)} />);
    dispose();
  });
}

/** Does this browser hand a picture on to other apps? It says so itself, and only then is it offered. */
const shares = () => {
  try { return !!navigator.canShare?.({ files: [new File([""], "a.png", { type: "image/png" })] }); } catch { return false; }
};

/** What can be done with a drawing of the app's own: a picture of it, to keep or to send on. */
function PictureOf(props: { drawing: HTMLElement; title: string; said: string }) {
  const [busy, setBusy] = createSignal(false);
  const make = async (then: (f: File) => Promise<unknown>) => {
    if (busy()) return;
    setBusy(true);
    try {
      const { pictureOf } = await import("../../lib/drawingPicture");
      await then(await pictureOf(props.drawing, props.title, props.said));
    } catch (e) {
      // (They closed the sheet again.)
      if ((e as Error)?.name !== "AbortError") toastError(e, "Couldn't make a picture of it");
    } finally {
      setBusy(false);
    }
  };
  const act = (icon: "download" | "share", label: string, then: (f: File) => Promise<unknown>) =>
    <button type="button" class="btn figure-act" aria-label={label} data-tip={label} aria-busy={busy()} onClick={() => void make(then)}><Icon name={icon} size={16} /><span>{label}</span></button>;
  return <>
    <Show when={shares()}>{act("share", "Share", (f) => navigator.share({ files: [f], title: props.title || undefined }))}</Show>
    {act("download", "Save as picture", (f) => saveBlob(f.name, f.type, f))}
  </>;
}

// A Markdown slot owns its DOM, not a live Solid tree. Move the drawing rather
// than reconstructing it from JSON so edits and the current step survive.
function enlarge(slot: HTMLElement, anchor: HTMLElement) {
  const head = slot.querySelector(".answer-chart-title");
  const title = head?.querySelector("strong")?.textContent ?? "", said = head?.querySelector(":scope > span")?.textContent ?? "";
  const drawing = document.createElement("div");
  drawing.className = slot.className;
  slot.style.height = getComputedStyle(slot).height;
  const table = slot.querySelector<HTMLDetailsElement>("details.answer-data");
  const wasOpen = table?.open;
  // On a screen taller than wide the numbers have their place below; else the drawing takes it all.
  if (table && innerHeight > innerWidth) table.open = true;
  const nodes = Array.from(slot.childNodes), was = { w: slot.clientWidth, h: slot.clientHeight };
  drawing.append(...nodes);
  const observer = new MutationObserver(() => { if (!slot.isConnected) close(); });
  const close = () => {
    observer.disconnect();
    slot.style.height = "";
    if (table) table.open = !!wasOpen;
    // The opener is back in the slot before the view goes: FullView returns
    // focus to it, and only if the view still had focus (one way back).
    slot.append(...nodes);
    dispose();
  };
  const dispose = render(() => <FigureView anchor={slot} opener={anchor} title={title} said={said} close={close} actions={<PictureOf drawing={drawing} title={title} said={said} />}>
    <div class="figure-scroll md md-answer" ref={(view) => onMount(() => fillView(view, drawing, was))}>{drawing}</div>
  </FigureView>, document.createElement("div"));
  observer.observe(document.body, { childList: true, subtree: true });
}
