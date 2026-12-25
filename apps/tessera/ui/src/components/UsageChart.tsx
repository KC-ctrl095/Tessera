// Settings → Usage: years of use as a stock chart. The big number and the date over it always say what is being
// looked at: the column under the finger or the mouse, the picked one, else the whole time shown. A finger slides
// along the columns and lifting it picks one; two fingers, the wheel and a drag zoom and go back in time; the strip
// under it is the whole history with the shown part marked. What it all adds up to is worked out in lib/usageView.ts.
import { For, Index, Show, batch, createEffect, createMemo, createSignal, createUniqueId, on, onCleanup, onMount, type JSX } from "solid-js";
import type { UsageTotals } from "../proto/UsageTotals";
import { type Span, type Track, type Unit, HOUR, MIN_DAYS, columnsOf, niceTicks, nextTo, plus, same, settled, spanText, startOf, sum, timeLabels, unitFor, viewOf } from "../lib/usageView";
import { lsGet, lsSet, reducedMotion } from "../lib/util";
import { Icon } from "./icons";
import { Unfold } from "./settings/kit";

/** Named models in the chart; the rest fold into one. */
const MAX_SERIES = 7;
const SLOTS = 16;

// ── colours ──────────────────────────────────────────────────────────────

/** The biggest models of the whole history have a colour of their own, the same in every view and after a restart. */
const own = new Map<string, number>(lsGet<[string, number][]>("tessera.usage.colors", []));
function claim(biggest: string[]) {
  const keep = new Set(biggest.slice(0, SLOTS));
  for (const key of keep) {
    if (own.has(key)) continue;
    const taken = new Set([...own].filter(([k]) => keep.has(k)).map(([, s]) => s));
    let slot = 0;
    while (taken.has(slot)) slot++;
    for (const [k, s] of own) if (s === slot) own.delete(k);
    own.set(key, slot);
  }
  lsSet("tessera.usage.colors", [...own]);
}
/** A colour for each of these: its own, the others get what is left. */
function slotsFor(keys: string[]): number[] {
  const taken = new Set(keys.map((k) => own.get(k)));
  let free = 0;
  return keys.map((k) => {
    const mine = own.get(k);
    if (mine !== undefined) return mine;
    while (taken.has(free)) free++;
    return free++;
  });
}

interface Series {
  /** `provider/model`; "" for all models or the ones without a colour of their own. */
  key: string;
  label: string;
  color: string;
}

const PAD_T = 8;
const PAD_B = 22;
const STRIP_H = 36;
/** The room the scale's numbers may take when columns are chosen (they never depend on the numbers). */
const AXIS = 40;
const MOVE_MS = 260;

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));

export function UsageChart(props: {
  /** The whole history, and the hours of one day (undefined: on their way). */
  track: Track;
  hours: (day: number) => Track | undefined;
  /** The server can tell hours. */
  hourly: boolean;
  first: number;
  today: number;
  /** The time shown, and the column picked in it. */
  win: Span;
  pick: Span | null;
  /** × leads back to what was shown before. */
  back: boolean;
  /** What the columns count: a number as text, and the word after it. */
  text: (v: number) => string;
  word: (v: number) => string;
  /** In words, for people who don't see the chart. */
  what: string;
  byModel: boolean;
  name: (model: string) => string;
  /** The models of the whole history by size (once it is here): the first ones keep their colours. */
  biggest: string[];
  onWin: (win: Span) => void;
  onPick: (pick: Span | null) => void;
  onOpen: (span: Span) => void;
  onBack: () => void;
  /** The controls between the chart and the models. */
  children?: JSX.Element;
  /** The numbers behind one column, for the table. */
  totals: (span: Span) => UsageTotals;
  columns: { head: string; cell: (t: UsageTotals) => string; title?: (t: UsageTotals) => string }[];
}) {
  let wrap!: HTMLDivElement;
  let svg!: SVGSVGElement;
  let strip: SVGSVGElement | undefined;
  const clip = createUniqueId();
  const [size, setSize] = createSignal<readonly [width: number, height: number, letters: number]>([600, 210, 12]);
  const width = () => size()[0];
  const H = () => size()[1];
  /** How large its words are: they grow with the text size. */
  const em = () => size()[2];

  const [unit, setUnit] = createSignal<Unit>("day");
  /** What is drawn right now, and where a zoom is on its way to (the same while a hand leads). */
  const [view, setView] = createSignal<Span>(props.win);
  const [aim, setAim] = createSignal<Span>(props.win);
  const [held, setHeld] = createSignal(false);
  /** The moment under the finger or the mouse. */
  const [hover, setHover] = createSignal<number | null>(null);

  // ── the numbers ──
  const hours = () => (unit() === "hour" ? props.hours(Math.floor(aim()[0] + 1e-6)) : undefined);
  const add = (model: string | null, span: Span) => {
    const t = Number.isInteger(span[0]) && Number.isInteger(span[1]) ? props.track : hours();
    return t ? sum(t, model, span) : 0;
  };
  /** A period begins here, maybe in the middle of a week: that week's column has only its later days. */
  const cut = () => (held() || props.win[0] <= props.first ? undefined : props.win[0]);
  /** (A sliver of one, under six pixels, goes with the next: the scale beside the plot is seldom wider than AXIS.) */
  const columns = (v: Span) => columnsOf(v, unit(), cut(), (6 * (v[1] - v[0])) / (width() - AXIS));
  const cols = createMemo(() => columns(view()));
  /** What a column counts: nothing after today. */
  const counted = (c: Span): Span => (unit() === "hour" ? c : [c[0], Math.min(c[1], props.today + 1)]);

  /** (Before anything is drawn: a colour given later would only be seen on the next visit.) */
  const claimed = createMemo(on(() => props.biggest.join("\n"), (all) => { if (all) claim(props.biggest); return all; }));
  /** The models drawn one by one (biggest first in the time shown) and the rest. */
  const series = createMemo<Series[]>((was) => {
    if (held() && was.length) return was;
    if (!props.byModel) return [{ key: "", label: "All models", color: "var(--series-1)" }];
    const ranked = [...props.track.models.keys()].map((k) => [k, add(k, props.win)] as const).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
    const named = ranked.slice(0, ranked.length > MAX_SERIES + 1 ? MAX_SERIES : MAX_SERIES + 1).map(([k]) => k);
    claimed();
    const slots = slotsFor(named), out = named.map((key, i) => ({ key, label: props.name(key), color: `var(--series-${slots[i] + 1})` }));
    if (ranked.length > named.length) out.push({ key: "", label: `${ranked.length - named.length} other models`, color: "var(--series-other)" });
    return out;
  }, [], { equals: (a, b) => a.length === b.length && a.every((s, i) => s.key === b[i].key && s.color === b[i].color && s.label === b[i].label) });
  /** Each of them in one column. */
  const parts = (c: Span) => {
    const list = series(), out: number[] = [];
    let named = 0;
    for (const s of list) {
      const v = s.key ? add(s.key, c) : Math.max(0, add(null, c) - named);
      named += v;
      out.push(v);
    }
    return out;
  };

  // ── the scale ──
  const ticks = createMemo(() => niceTicks(Math.max(0, ...columns(aim()).map((c) => add(null, c)))), undefined, { equals: (a, b) => a.join() === b.join() });
  const goal = () => ticks()[ticks().length - 1];
  const [top, setTop] = createSignal(1);
  const axisW = createMemo<number>((was) => (held() && was ? was : Math.max(30, ...ticks().map((t) => props.text(t).length * 0.6 * em() + 9))), 0);
  const plotW = () => Math.max(1, width() - axisW());
  const px = () => plotW() / (view()[1] - view()[0]);
  const xOf = (at: number) => axisW() + (at - view()[0]) * px();
  const yOf = (v: number) => PAD_T + (H() - PAD_T - PAD_B) * (1 - v / top());

  // ── moving ──
  let raf = 0, last = 0;
  let move: { from: Span; to: Span; since: number } | null = null;
  const frame = (now: number) => {
    raf = 0;
    batch(() => {
      if (move) {
        const t = Math.min(1, (now - move.since) / MOVE_MS), k = 1 - (1 - t) ** 3;
        const [a0, b0] = move.from, [a1, b1] = move.to, l0 = b0 - a0, l1 = b1 - a1;
        // By ratio, around the place that stays where it is: that is how a zoom looks even.
        const len = l0 * (l1 / l0) ** k;
        const rest = Math.abs(l0 - l1) < 1e-6 ? 1 - k : (len - l1) / (l0 - l1);
        const a = a1 + (a0 - a1) * rest;
        setView(t < 1 ? [a, a + len] : move.to);
        if (t >= 1) move = null;
      }
      const to = goal(), at = top();
      setTop(Math.abs(to - at) < to * 0.004 ? to : at + (to - at) * (1 - Math.exp((last - now) / 60)));
    });
    last = now;
    if (move || top() !== goal()) raf = requestAnimationFrame(frame);
  };
  const run = () => {
    if (raf) return;
    last = performance.now();
    raf = requestAnimationFrame(frame);
  };
  const still = (to: Span) => {
    cancelAnimationFrame(raf);
    raf = 0;
    move = null;
    setView(to);
    setTop(goal());
  };
  onCleanup(() => cancelAnimationFrame(raf));

  // Another time, another width, the first numbers: the columns that fit it.
  createEffect(
    on([() => props.win, width, () => props.hourly, () => props.first, held], ([win, w, , , hand], was) => {
      if (hand) return;
      const u = unitFor(win[1] - win[0], w - AXIS, props.hourly), to = viewOf(win, u, props.first);
      const moved = !!was && was[1] === w && !same(to, view());
      batch(() => {
        setUnit(u);
        setAim(to);
        if (!moved || reducedMotion()) still(to);
      });
      if (moved && !reducedMotion()) {
        move = { from: view(), to, since: performance.now() };
        run();
      }
    }),
  );
  // Another scale: it slides, unless something else is counted now.
  createEffect(on([goal, () => props.what, () => props.track], ([to, what, tr], was) => (!was || was[1] !== what || was[2] !== tr || reducedMotion() ? setTop(to) : run())));

  onMount(() => {
    const measure = () => {
      const w = Math.max(200, wrap.clientWidth), letters = parseFloat(getComputedStyle(svg).fontSize);
      setSize((s) => (s[0] === w && s[2] === letters ? s : [w, w < 480 ? 200 : w < 760 ? 230 : 250, letters]));
    };
    const ro = new ResizeObserver(measure);
    ro.observe(wrap);
    measure();
    svg.addEventListener("wheel", onWheel, { passive: false });
    onCleanup(() => ro.disconnect());
  });

  // ── drawing ──
  /** One outline per model, so a frame changes a handful of attributes. Only a column's top has round corners. */
  const draw = (list: Span[]) => {
    const out = series().map(() => "");
    for (const c of list) {
      const slot = (c[1] - c[0]) * px(), w = clamp(slot * 0.74, Math.min(slot, 1.5), 36), x = xOf(c[0]) + (slot - w) / 2;
      // From the baseline up, a pixel between them. What is thinner than that is left out: it would only be noise.
      const f = (n: number) => n.toFixed(2), values = parts(c), all = values.reduce((n, v) => n + v, 0);
      if (!(all > 0)) continue;
      const drawn: [i: number, y: number, h: number][] = [];
      let acc = 0;
      values.forEach((v, i) => {
        const y1 = yOf(acc), h = y1 - yOf((acc += v)) - (acc < all ? 1 : 0);
        if (h >= 1) drawn.push([i, y1, h]);
      });
      // Too low for its parts, a column is one piece in its biggest model's colour: use never looks like none.
      const tall = yOf(0) - yOf(all);
      if (tall < 2 || !drawn.length) drawn.splice(0, drawn.length, [values.indexOf(Math.max(...values)), yOf(0), Math.max(1, tall)]);
      drawn.forEach(([i, y, h], n) => {
        const r = n === drawn.length - 1 ? Math.min(2, w / 4, h) : 0;
        out[i] += r < 0.5 ? `M${f(x)},${f(y - h)}h${f(w)}v${f(h)}h${f(-w)}z` : `M${f(x)},${f(y)}v${f(r - h)}q0,${f(-r)} ${f(r)},${f(-r)}h${f(w - 2 * r)}q${f(r)},0 ${f(r)},${f(r)}v${f(h - r)}z`;
      });
    }
    return out;
  };
  const shapes = createMemo(() => draw(cols()));
  /** The column being looked at: under the finger or the mouse, else the picked one (several, when they are narrower now). */
  const under = () => {
    const at = hover();
    if (at === null) return null;
    const list = cols();
    return list.find((c) => at < c[1] - 1e-9) ?? list[list.length - 1] ?? null;
  };
  const lit = createMemo<Span | null>(() => {
    const c = under();
    return c ? counted(c) : props.pick;
  }, null, { equals: same });
  const litCols = createMemo(() => {
    const l = lit();
    return l ? cols().filter((c) => c[0] < l[1] - 1e-6 && c[1] > l[0] + 1e-6) : [];
  });
  const litShapes = createMemo(() => (lit() ? draw(litCols()) : []));
  const labels = createMemo(() => {
    const w = width();
    let end = -99;
    return timeLabels(view(), unit(), (plotW() * 12) / em()).flatMap((l) => {
      const half = l.text.length * 0.28 * em(), x = clamp(xOf(l.at), axisW() + half - 6, w - half);
      // Nothing half outside, nothing on top of the one before.
      if (xOf(l.at) < axisW() || xOf(l.at) > w + 2 || x - half < end + 6) return [];
      end = x + half;
      return [{ x, text: l.text }];
    });
  });

  // ── what is being looked at ──
  const shown = (): Span => lit() ?? props.win;
  const value = () => add(null, shown());
  /** Looking inside the picked column: what its columns would be. */
  const inside = (): Unit | null => {
    const p = props.pick;
    if (!p || unit() === "hour") return null;
    const u = unitFor(p[1] - p[0], width() - AXIS, props.hourly);
    return u === "day" && unit() === "day" ? null : u;
  };
  const pickCol = (c: Span) => (same(counted(c), props.pick) && inside() ? props.onOpen(counted(c)) : props.onPick(counted(c)));

  /** The picked column's neighbour; the chart follows when it is out of view. */
  const step = (by: 1 | -1) => {
    const p = props.pick, u = unit(), list = cols(), i = p ? list.findIndex((x) => same(counted(x), p)) : by < 0 ? list.length : -1;
    const near = p && i < 0 ? undefined : list[i + by];
    const c = counted(near ?? (by < 0 ? [startOf(p![0] - HOUR / 2, u), p![0]] : [p![1], plus(startOf(p![1], u), u)]));
    if (c[1] <= (u === "hour" ? props.win[0] : props.first) + 1e-6 || c[0] >= (u === "hour" ? props.win[1] : props.today + 1) - 1e-6) return;
    const len = props.win[1] - props.win[0];
    batch(() => {
      if (c[0] < props.win[0] - 1e-6) props.onWin([c[0], c[0] + len]);
      else if (c[1] > props.win[1] + 1e-6) props.onWin([c[1] - len, c[1]]);
      props.onPick(c);
    });
  };
  /** A chart moved or zoomed away from the picked column lets it go. */
  const moveTo = (win: Span) =>
    batch(() => {
      if (props.pick && (props.pick[0] < win[0] - 1e-6 || props.pick[1] > win[1] + 1e-6)) props.onPick(null);
      props.onWin(win);
    });
  const page = (by: 1 | -1) => moveTo(nextTo(props.win, by, props.first, props.today));
  /** Is there anything on that side of the picked column, or of all that is shown? The hours picked in a day stay in it. */
  const can = (by: 1 | -1, pick = props.pick) => {
    const at = pick ?? props.win, inDay = pick && unit() === "hour";
    return by < 0 ? at[0] > (inDay ? props.win[0] : props.first) + 1e-6 : at[1] < (inDay ? props.win[1] : props.today + 1) - 1e-6;
  };
  const go = (by: 1 | -1) => (props.pick ? step(by) : page(by));

  // ── hands ──
  const timeAt = (clientX: number) => {
    const f = clamp((clientX - svg.getBoundingClientRect().left - axisW()) / plotW(), 0, 1);
    return view()[0] + f * (view()[1] - view()[0]);
  };
  const ends = (): Span => [Math.min(props.first, props.win[0]), plus(startOf(props.today, unit()), unit())];
  /** Show this much from here, as long as a hand leads: no further than the history goes. */
  const lead = (from: number, days: number) => {
    const [lo, hi] = ends(), len = clamp(days, MIN_DAYS, hi - lo), a = clamp(from, lo, hi - len);
    const w = width() - AXIS, u = unitFor(len, w);
    move = null;
    batch(() => {
      setHeld(true);
      setHover(null);
      // Close to where columns change they keep what they are, or they would flicker.
      if (u !== unit() && unitFor(len * 0.93, w) === u && unitFor(len * 1.07, w) === u) setUnit(u);
      setView([a, a + len]);
      setAim([a, a + len]);
    });
    run();
  };
  const letGo = () => {
    if (!held()) return;
    const v = view(), u = unitFor(v[1] - v[0], width() - AXIS);
    batch(() => {
      moveTo(settled(v, u, props.first, props.today));
      setHeld(false);
    });
  };
  /** Zooming means nothing to the hours of a day. */
  const fixed = () => props.win[1] - props.win[0] <= 1;

  const fingers = new Map<number, number>();
  let grab: { at: number[]; view: Span } | null = null;
  let press: { x: number; view: Span; moved: boolean } | null = null;
  const onDown = (e: PointerEvent) => {
    if (e.pointerType === "touch") {
      fingers.set(e.pointerId, e.clientX);
      press = { x: e.clientX, view: view(), moved: false };
      if (fingers.size === 2 && !fixed()) {
        setHover(null);
        grab = { at: [...fingers.values()].map(timeAt), view: view() };
      }
    } else if (e.button === 0) press = { x: e.clientX, view: view(), moved: false };
  };
  const onMove = (e: PointerEvent) => {
    if (e.pointerType === "touch") {
      if (!fingers.has(e.pointerId)) return;
      fingers.set(e.pointerId, e.clientX);
      if (press && Math.abs(e.clientX - press.x) > 6) press.moved = true;
      if (grab && fingers.size === 2) {
        const left = svg.getBoundingClientRect().left + axisW(), f = [...fingers.values()].map((x) => (x - left) / plotW());
        const apart = f[1] - f[0], was = grab.at[1] - grab.at[0];
        // Crossed or together: as far as it goes.
        const len = clamp(apart * was > 0 ? was / apart : Infinity, MIN_DAYS, ends()[1] - ends()[0]);
        lead((grab.at[0] + grab.at[1]) / 2 - ((f[0] + f[1]) / 2) * len, len);
      } else if (!grab) setHover(timeAt(e.clientX));
      return;
    }
    if (press && e.buttons & 1) {
      if (!press.moved && (Math.abs(e.clientX - press.x) < 5 || fixed())) return;
      if (!press.moved) svg.setPointerCapture(e.pointerId);
      press.moved = true;
      const len = press.view[1] - press.view[0];
      return lead(press.view[0] - ((e.clientX - press.x) / plotW()) * len, len);
    }
    setHover(timeAt(e.clientX));
  };
  const onUp = (e: PointerEvent) => {
    const p = press, alone = fingers.size < 2 && !grab;
    if (e.pointerType === "touch") {
      fingers.delete(e.pointerId);
      if (fingers.size) return;
      grab = null;
    }
    press = null;
    if (held()) return letGo();
    if (!p || !alone || (e.pointerType !== "touch" && e.button !== 0)) return;
    const at = timeAt(e.clientX);
    setHover(at);
    const c = under();
    setHover(null);
    if (!c) return;
    // Sliding onto the picked column doesn't open it, a tap on it does.
    if (p.moved) props.onPick(counted(c));
    else pickCol(c);
  };
  const onCancel = (e: PointerEvent) => {
    fingers.delete(e.pointerId);
    if (!fingers.size) grab = null;
    press = null;
    setHover(null);
    letGo();
  };
  let wheelEnd: ReturnType<typeof setTimeout> | undefined;
  const onWheel = (e: WheelEvent) => {
    const side = e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX;
    if (!e.ctrlKey && Math.abs(side) <= Math.abs(e.shiftKey ? 0 : e.deltaY)) return; // the page scrolls
    e.preventDefault();
    if (fixed()) return;
    const [a, b] = view(), len = b - a, line = e.deltaMode ? 24 : 1;
    if (e.ctrlKey) {
      const at = timeAt(e.clientX), to = clamp(len * Math.exp(clamp(e.deltaY * line, -40, 40) * 0.01), MIN_DAYS, ends()[1] - ends()[0]);
      lead(at - ((at - a) / len) * to, to);
    } else lead(a + (side * line * len) / plotW(), len);
    clearTimeout(wheelEnd);
    wheelEnd = setTimeout(letGo, 180);
  };
  onCleanup(() => clearTimeout(wheelEnd));
  const zoom = (by: number) => {
    if (fixed()) return;
    const [a, b] = props.win, mid = props.pick ? (props.pick[0] + props.pick[1]) / 2 : b, len = clamp((b - a) * by, MIN_DAYS, ends()[1] - ends()[0]);
    const from = clamp(mid - ((mid - a) / (b - a)) * len, ends()[0], ends()[1] - len);
    moveTo(settled([from, from + len], unitFor(len, width() - AXIS), props.first, props.today));
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const list = cols();
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      const by = e.key === "ArrowLeft" ? -1 : 1;
      if (e.shiftKey) can(by, null) && page(by);
      else step(by);
    } else if (e.key === "Home") props.onPick(counted(list[0]));
    else if (e.key === "End") props.onPick(counted(list[list.length - 1]));
    else if ((e.key === "Enter" || e.key === " ") && props.pick && inside()) props.onOpen(props.pick);
    else if (e.key === "+" || e.key === "=") zoom(1 / 1.6);
    else if (e.key === "-") zoom(1.6);
    else return;
    e.preventDefault();
  };
  /** Escape closes only what is open here (the dialog stays), from the chart or its buttons. */
  const onEscape = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented || !(props.pick || props.back)) return;
    e.preventDefault();
    if (props.pick) props.onPick(null);
    else props.onBack();
  };
  /** A button that goes with what it did hands the keys back to the chart. */
  const refocus = () => svg.focus({ preventScroll: true });

  // ── the whole history ──
  const stripUnit = createMemo<Unit>(() => {
    const day = width() / (props.today + 1 - props.first);
    return day >= 2 ? "day" : day * 7 >= 2 ? "week" : "month";
  });
  const all = createMemo<Span>(() => [startOf(props.first, stripUnit()), plus(startOf(props.today, stripUnit()), stripUnit())]);
  const sx = (at: number) => (clamp(at, all()[0], all()[1]) - all()[0]) * (width() / (all()[1] - all()[0]));
  const outline = createMemo(() => {
    const list = columnsOf(all(), stripUnit()).map((c) => [c, sum(props.track, null, c)] as const), max = Math.max(1e-12, ...list.map((c) => c[1]));
    return list
      .filter((c) => c[1] > 0)
      .map(([c, v]) => {
        const x = sx(c[0]), w = sx(c[1]) - x, gap = w > 3 ? 1 : 0, h = Math.max(1, (v / max) * (STRIP_H - 8));
        return `M${x.toFixed(1)},${STRIP_H - 1}v${(-h).toFixed(1)}h${(w - gap).toFixed(1)}v${h.toFixed(1)}z`;
      })
      .join("");
  });
  /** The part shown, never too narrow to see and to take hold of. */
  const frameX = createMemo<readonly [number, number]>(() => {
    const a = sx(view()[0]), b = sx(view()[1]), w = Math.max(16, b - a), x = clamp((a + b - w) / 2, 0, width() - w);
    return [x, x + w];
  });
  let slide: { part: "all" | "from" | "to"; x: number; view: Span } | null = null;
  const stripTime = (clientX: number) => all()[0] + ((clientX - strip!.getBoundingClientRect().left) / width()) * (all()[1] - all()[0]);
  const onStripDown = (e: PointerEvent) => {
    if (e.pointerType !== "touch" && e.button !== 0) return;
    const x = e.clientX - strip!.getBoundingClientRect().left, [a, b] = frameX(), near = e.pointerType === "touch" ? 20 : 8;
    // Its ends can be pulled when there is room to tell them from the middle.
    const ends = b - a > near * 3;
    const part = ends && Math.abs(x - a) < near ? "from" : ends && Math.abs(x - b) < near ? "to" : "all";
    let from = props.win[1] - props.win[0] <= 1 ? ([props.win[0] - 3, props.win[0] + 4] as Span) : view();
    if (part === "all" && (x < a - near || x > b + near)) {
      const mid = stripTime(e.clientX), half = (from[1] - from[0]) / 2;
      from = [mid - half, mid + half];
      lead(from[0], from[1] - from[0]);
      from = view();
    }
    slide = { part, x: e.clientX, view: from };
    strip!.setPointerCapture(e.pointerId);
  };
  const onStripMove = (e: PointerEvent) => {
    if (!slide) return;
    const by = ((e.clientX - slide.x) / width()) * (all()[1] - all()[0]), [a, b] = slide.view;
    if (!held() && Math.abs(e.clientX - slide.x) < 3) return;
    if (slide.part === "all") lead(a + by, b - a);
    else if (slide.part === "from") {
      const from = clamp(a + by, ends()[0], b - MIN_DAYS);
      lead(from, b - from);
    } else lead(a, Math.max(MIN_DAYS, b + by - a));
  };
  const onStripUp = () => {
    slide = null;
    letGo();
  };

  // ── the page ──
  const share = (v: number, of: number) => (v <= 0 ? "" : v / of < 0.005 ? "<1%" : `${Math.round((v / of) * 100)}%`);
  const rows = createMemo(() => (lit() ? parts(shown()) : series().length ? parts(props.win) : []));
  const list = () => columns(viewOf(props.win, unit(), props.first)).map(counted).reverse().map((c) => ({ c, t: props.totals(c) })).filter((r) => r.t.requests > 0);
  const [table, setTable] = createSignal(false);

  return (
    <div class="usage-viz" onKeyDown={onEscape}>
      <div class="usage-read">
        <div class="usage-read-value">
          <strong>{props.text(value())}</strong> {props.word(value())}
        </div>
        <button type="button" class="icon-btn" aria-label={props.pick ? `Previous ${unit()}` : "Earlier"} disabled={!can(-1)} onClick={() => (go(-1), can(-1) || refocus())}>
          <Icon name="chevronLeft" size={18} />
        </button>
        <button type="button" class="icon-btn" aria-label={props.pick ? `Next ${unit()}` : "Later"} disabled={!can(1)} onClick={() => (go(1), can(1) || refocus())}>
          <Icon name="chevronRight" size={18} />
        </button>
      </div>
      <div class="usage-when">
        <span class="usage-when-text" aria-live={hover() === null ? "polite" : "off"}>
          {spanText(shown(), props.today)}
          <Show when={!lit() && unit() !== "hour"}>
            <span class="usage-when-unit"> by {unit()}</span>
          </Show>
        </span>
        <Show when={same(lit(), props.pick) && inside()}>
          {(u) => (
            <button type="button" class="btn btn-sm btn-ghost usage-open" onClick={() => { if (props.pick) props.onOpen(props.pick); refocus(); }}>
              Show {u()}s
            </button>
          )}
        </Show>
        <Show when={props.pick || props.back}>
          <button type="button" class="icon-btn usage-back" aria-label={props.pick ? "Show the whole time again" : "Back"} onClick={() => { if (props.pick) props.onPick(null); else props.onBack(); refocus(); }}>
            <Icon name="x" size={15} />
          </button>
        </Show>
      </div>

      <div class="usage-plot" ref={wrap}>
        <svg
          ref={svg}
          width={width()}
          height={H()}
          viewBox={`0 0 ${width()} ${H()}`}
          role="group"
          tabindex="0"
          aria-label={`${props.what} by ${unit()}. The arrow keys go from ${unit()} to ${unit()}, Enter looks inside one, plus and minus zoom.`}
          data-unit={unit()}
          classList={{ held: held() }}
          onKeyDown={onKey}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onCancel}
          onPointerLeave={(e) => {
            if (e.pointerType === "touch" || held()) return;
            press = null;
            setHover(null);
          }}
        >
          <clipPath id={clip}>
            <rect x={axisW()} y={0} width={plotW()} height={H()} />
          </clipPath>
          <For each={ticks()}>
            {(t) => (
              <>
                <line class={t === 0 ? "usage-base" : "usage-grid"} x1={axisW()} x2={width()} y1={yOf(t)} y2={yOf(t)} />
                <text class="usage-tick" x={axisW() - 7} y={yOf(t)} dy="0.32em" text-anchor="end">
                  {props.text(t)}
                </text>
              </>
            )}
          </For>
          <g clip-path={`url(#${clip})`}>
            <Show when={litCols()[0]}>
              <line class="usage-hair" x1={(xOf(litCols()[0][0]) + xOf(litCols()[litCols().length - 1][1])) / 2} x2={(xOf(litCols()[0][0]) + xOf(litCols()[litCols().length - 1][1])) / 2} y1={0} y2={H() - PAD_B} />
            </Show>
            <g class="usage-bars" classList={{ dim: litCols().length > 0 }}>
              <Index each={series()}>{(s, i) => <path d={shapes()[i]} style={{ fill: s().color }} />}</Index>
            </g>
            <Index each={litCols().length ? series() : []}>{(s, i) => <path d={litShapes()[i]} style={{ fill: s().color }} />}</Index>
          </g>
          <For each={labels()}>
            {(l) => (
              <text class="usage-tick" x={l.x} y={H() - 5} text-anchor="middle">
                {l.text}
              </text>
            )}
          </For>
        </svg>
        <Show when={unit() === "hour" && !hours() && value() > 0}>
          <span class="usage-wait" aria-busy="true">
            <span class="usage-spinner" />
          </span>
        </Show>
        <Show when={add(null, props.win) <= 0 && !held()}>
          <span class="usage-wait">Nothing used</span>
        </Show>
      </div>

      <Show when={props.today - props.first > 35}>
        <svg
          ref={strip}
          class="usage-strip"
          width={width()}
          height={STRIP_H}
          viewBox={`0 0 ${width()} ${STRIP_H}`}
          aria-hidden="true"
          onPointerDown={onStripDown}
          onPointerMove={onStripMove}
          onPointerUp={onStripUp}
          onPointerCancel={onStripUp}
        >
          <path class="usage-strip-bars" d={outline()} />
          <rect class="usage-strip-rest" x={0} y={0} width={frameX()[0]} height={STRIP_H} />
          <rect class="usage-strip-rest" x={frameX()[1]} y={0} width={Math.max(0, width() - frameX()[1])} height={STRIP_H} />
          <rect class="usage-strip-frame" x={frameX()[0] + 0.5} y={0.5} width={frameX()[1] - frameX()[0] - 1} height={STRIP_H - 1} rx={2} />
          <Show when={frameX()[1] - frameX()[0] > 40}>
            <line class="usage-strip-grip" x1={frameX()[0] + 5} x2={frameX()[0] + 5} y1={12} y2={STRIP_H - 12} />
            <line class="usage-strip-grip" x1={frameX()[1] - 5} x2={frameX()[1] - 5} y1={12} y2={STRIP_H - 12} />
          </Show>
        </svg>
      </Show>

      {props.children}

      <Show when={props.byModel && series().length > 0}>
        <ul class="usage-models" aria-label={`${props.what} by model`}>
          <Index each={series()}>
            {(s, i) => (
              <li classList={{ none: !(rows()[i] > 0) }}>
                <span class="usage-swatch" style={{ background: s().color }} />
                <span class="usage-models-name">{s().label}</span>
                <strong>{rows()[i] > 0 ? props.text(rows()[i]) : "–"}</strong>
                <span class="usage-models-share">{share(rows()[i], value())}</span>
              </li>
            )}
          </Index>
        </ul>
      </Show>

      <details class="usage-days" onToggle={(e) => setTable(e.currentTarget.open)}>
        <summary>Numbers per {unit()}<Unfold /></summary>
        <Show when={table()}>
          <div class="usage-table-wrap">
            <table class="usage-table">
              <thead>
                <tr>
                  <th scope="col">{unit()[0].toUpperCase() + unit().slice(1)}</th>
                  <For each={props.columns}>{(c) => <th scope="col">{c.head}</th>}</For>
                </tr>
              </thead>
              <tbody>
                <For each={list()}>
                  {(r) => (
                    <tr>
                      <th scope="row">{spanText(r.c, props.today)}</th>
                      <For each={props.columns}>{(c) => <td title={c.title?.(r.t)}>{c.cell(r.t)}</td>}</For>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        </Show>
      </details>
    </div>
  );
}
