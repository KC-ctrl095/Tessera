// The `diagram` answer fence. Its JSON is data, never markup.
import { diagramLayout, type Link } from "../../lib/diagramLayout";
import { object, strings, text, tone } from "./answerData";
import "../../styles/answer-diagram.css";

type Item = { id: string; label: string; sub?: string; tone?: string; shape?: string; detail?: string };
type Edge = Link & { label?: string; dashed?: boolean };
type Diagram = { title?: string; note?: string; right: boolean; arrows: boolean; nodes: Item[]; edges: Edge[] };
const colours = { good: "--ok", warn: "--warn", bad: "--err", accent: "--accent-text" };

function validate(x: unknown): Diagram | null {
  if (!object(x) || !strings(x, { title: 64, note: 180 }) ||
      (x.direction !== undefined && x.direction !== "down" && x.direction !== "right") ||
      (x.arrows !== undefined && typeof x.arrows !== "boolean") ||
      !Array.isArray(x.nodes) || !x.nodes.length || x.nodes.length > 24 ||
      (x.edges !== undefined && (!Array.isArray(x.edges) || x.edges.length > 40))) return null;
  const ids = new Set<string>();
  for (const n of x.nodes) {
    if (!object(n) || !text(n.id, 24) || !/^[A-Za-z0-9_-]+$/.test(n.id) || ids.has(n.id) ||
        !text(n.label, 40) || !n.label.trim() || !strings(n, { sub: 48, detail: 400 }) ||
        (n.shape !== undefined && n.shape !== "box" && n.shape !== "round") ||
        (n.tone !== undefined && tone(n.tone) === "neutral" && !(text(n.tone, 2) && /^c[1-6]$/.test(n.tone)))) return null;
    ids.add(n.id);
  }
  const edges: Edge[] = [];
  for (const raw of x.edges ?? []) {
    if (Array.isArray(raw) && raw.length !== 2 && raw.length !== 3) return null;
    const e = Array.isArray(raw) ? { from: raw[0], to: raw[1], label: raw[2] } : raw;
    if (!object(e) || !text(e.from, 24) || !text(e.to, 24) || !ids.has(e.from) || !ids.has(e.to) || e.from === e.to ||
        !strings(e, { label: 24 }) || (e.dashed !== undefined && typeof e.dashed !== "boolean")) return null;
    edges.push(e as Edge);
  }
  return { title: x.title as string | undefined, note: x.note as string | undefined,
    nodes: x.nodes, edges, right: x.direction === "right", arrows: x.arrows !== false };
}

function part<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, content?: string) {
  const el = document.createElement(tag);
  el.className = cls;
  if (content !== undefined) el.textContent = content;
  return el;
}

function node(item: Item) {
  const el = item.detail === undefined ? part("div", "diagram-node") : part("button", "diagram-node");
  if (el instanceof HTMLButtonElement) el.type = "button";
  if (item.shape === "round") el.classList.add("round");
  if (item.tone) {
    const t = tone(item.tone);
    el.style.setProperty("--ink", `var(${t === "neutral" ? `--answer-${item.tone}` : colours[t]})`);
    el.classList.add("toned");
  }
  el.append(part("span", "diagram-label", item.label));
  if (item.sub) el.append(part("span", "diagram-sub", item.sub));
  return el;
}

function panel(items: Item[], boxes: Map<string, HTMLElement>) {
  const body = part("div", "diagram-detail");
  const heading = part("strong", "diagram-heading");
  const detail = part("div", "diagram-description");
  detail.setAttribute("aria-live", "polite");
  detail.setAttribute("aria-atomic", "true");
  const copy = part("div", "diagram-copy");
  const controls = part("div", "diagram-controls");
  const count = part("span", "diagram-count");
  const prev = part("button", "diagram-prev", "Previous");
  const next = part("button", "diagram-next", "Next");
  prev.type = next.type = "button";
  let current = 0;
  function select(i: number) {
    current = i;
    items.forEach((n, j) => boxes.get(n.id)!.setAttribute("aria-pressed", String(i === j)));
    heading.textContent = items[i].label;
    copy.textContent = items[i].detail!;
    count.textContent = `${i + 1} / ${items.length}`;
    prev.disabled = i === 0;
    next.disabled = i === items.length - 1;
  }
  items.forEach((n, i) => boxes.get(n.id)!.onclick = () => select(i));
  prev.onclick = () => select(current - 1);
  next.onclick = () => select(current + 1);
  select(0);
  // Let the longest step set the height, including after a width change.
  const active = part("div", "diagram-active");
  active.append(heading, copy);
  detail.append(active);
  for (const item of items) {
    const reserve = part("div", "diagram-reserve");
    reserve.setAttribute("aria-hidden", "true");
    reserve.append(part("strong", "diagram-heading", item.label), part("div", "diagram-copy", item.detail!));
    detail.append(reserve);
  }
  controls.append(prev, count, next);
  body.append(detail, controls);
  return body;
}

type Point = [number, number];
const distance = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]);
function toward(a: Point, b: Point, amount: number): Point {
  const t = amount / (distance(a, b) || 1);
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

function elbows(points: Point[], fork: boolean, join: boolean) {
  let d = `M${points[0]}`;
  for (let i = 1; i < points.length - 1; i++) {
    const a = points[i - 1], b = points[i], c = points[i + 1];
    // A shared bus has T junctions at the trunk, bends only at its ends.
    if ((fork && i === 1) || (join && i === points.length - 2)) {
      d += ` L${b}`;
      continue;
    }
    const r = Math.min(6, distance(a, b) / 2, distance(b, c) / 2);
    d += ` L${toward(b, a, r)} Q${b} ${toward(b, c, r)}`;
  }
  return `${d} L${points.at(-1)}`;
}

const svgNS = "http://www.w3.org/2000/svg";
function connect(graph: HTMLElement, d: Diagram, boxes: Map<string, HTMLElement>, slot: HTMLElement) {
  const { ranks, spans } = diagramLayout([...boxes.keys()], d.edges);
  const canvas = part("div", "diagram-canvas");
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("aria-hidden", "true");
  canvas.append(svg);
  const rows = ranks.map(ids => {
    const row = part("div", "diagram-rank");
    row.append(...ids.map(id => boxes.get(id)!));
    canvas.append(row);
    return row;
  });
  canvas.style.setProperty("--widest", String(Math.max(...ranks.map(r => r.length))));
  if (!d.right && !d.edges.length) {
    graph.append(canvas);
    return;
  }
  // A labelled edge can change a row gap during the first fit. Don't
  // expose a provisional layout to the reader or the following paragraph.
  // Only the branch below installs the observer that ends this state, so a
  // diagram that returned above must never get it (it would hide for good).
  // The state is on the answer's slot, where the styles hide it and the prose
  // after it with plain sibling selectors (no :has() deciding visibility).
  graph.classList.add("fitting");
  slot.classList.add("fitting");
  const adjacent = (j: number) => spans[j].to === spans[j].from + 1;
  const wires = d.edges.map((edge, i) => {
    const path = document.createElementNS(svgNS, "path");
    if (edge.dashed) path.setAttribute("stroke-dasharray", "4 4");
    svg.append(path);
    const head = d.arrows ? document.createElementNS(svgNS, "polygon") : null;
    if (head) svg.append(head);
    const label = edge.label ? part("span", "diagram-edge", edge.label) : null;
    if (label) canvas.append(label);
    const { from, to } = spans[i];
    const fork = d.edges.some((e, j) => j !== i && adjacent(j) && e.from === edge.from);
    const join = d.edges.some((e, j) => j !== i && adjacent(j) && e.to === edge.to);
    const branch = adjacent(i) && (fork || join);
    if (label && branch) label.classList.add("branch");
    return { edge, path, head, label, from, to, outside: !adjacent(i), fork, join, branch };
  });

  // Size the gutters independently of the nodes. Observing a zero-height width
  // probe avoids a resize feedback loop when switching between rows and columns.
  const width = part("div", "diagram-width");
  graph.append(width, canvas);
  let right = false, gutter = 0;
  const fit = new ResizeObserver(() => {
    const gaps = ranks.slice(1).map((r, i) => ({ x: 40, y: r.length > 1 || ranks[i].length > 1 ? 38 : 26 }));
    let railX = 0, railY = 0;
    for (const { label, from, outside, branch } of wires) {
      const w = label?.offsetWidth ?? 0, h = label?.offsetHeight ?? 0;
      if (outside) {
        railX = Math.max(railX, w + 36);
        railY = Math.max(railY, h + 36);
      } else if (label) {
        // Branch labels sit on the individual legs, clear of the shared bus.
        gaps[from].x = Math.max(gaps[from].x, branch ? 2 * w + 48 : w + 36);
        gaps[from].y = Math.max(gaps[from].y, branch ? 2 * h + 44 : h + 30);
      }
    }
    right = d.right && width.clientWidth >= 8 + 96 * ranks.length + gaps.reduce((n, g) => n + g.x, 0);
    canvas.classList.toggle("right", right);
    gutter = right ? railY : railX;
    canvas.style.setProperty("--rail", `${gutter}px`);
    gaps.forEach((g, i) => rows[i].style.setProperty("--rank-gap", `${right ? g.x : g.y}px`));
  });
  fit.observe(width);
  for (const { label } of wires) if (label) fit.observe(label);

  // Work in (cross-axis, flow-axis) coordinates until the last step. Nothing
  // here depends on the original slot surviving a streaming hand-off.
  const draw = new ResizeObserver(() => {
    const origin = canvas.getBoundingClientRect();
    if (origin.width) {
      graph.classList.remove("fitting");
      slot.classList.remove("fitting");
    }
    if (!origin.width || !wires.length) return;
    const xy = ([x, y]: Point): Point => right ? [y, x] : [x, y];
    // On the whole window it is drawn bigger: the lines are measured in its own pixels.
    const k = origin.width / canvas.offsetWidth;
    const bounds = (el: HTMLElement) => {
      const b = el.getBoundingClientRect();
      const [left, top] = xy([(b.left - origin.left) / k, (b.top - origin.top) / k]);
      const [end, bottom] = xy([(b.right - origin.left) / k, (b.bottom - origin.top) / k]);
      return { top, bottom, end, x: (left + end) / 2, y: (top + bottom) / 2 };
    };
    const rects = new Map([...boxes].map(([id, el]) => [id, bounds(el)]));
    const bands = rows.map(bounds);
    const bus = (i: number) => (bands[i].bottom + bands[i + 1].top) / 2;
    const rail = Math.max(...[...rects.values()].map(b => b.end)) + gutter / 2;
    for (const { edge, path, head, label, from, to, outside, fork, join } of wires) {
      const a = rects.get(edge.from)!, b = rects.get(edge.to)!;
      let points: Point[], middle: Point;
      if (!outside) {
        const y = bus(from);
        points = [[a.x, a.bottom], [b.x, b.top]];
        if (a.x !== b.x) points.splice(1, 0, [a.x, y], [b.x, y]);
        middle = fork ? [b.x, (y + b.top) / 2] : join ? [a.x, (a.bottom + y) / 2] : [(a.x + b.x) / 2, y];
      } else {
        // Bypass intervening ranks along the outside rail. Reach interior
        // nodes via a clear inter-rank gap rather than through their peers.
        const start: Point[] = ranks[from].at(-1) === edge.from ? [[a.end, a.y]] :
          [[a.x, from < to ? a.bottom : a.top], [a.x, bus(from < to ? from : from - 1)]];
        const end: Point[] = ranks[to].at(-1) === edge.to ? [[b.end, b.y]] :
          [[b.x, from < to ? b.top : b.bottom], [b.x, bus(from < to ? to - 1 : to)]];
        const y1 = start.at(-1)![1], y2 = end.at(-1)![1];
        points = [...start, [rail, y1], [rail, y2], ...end.reverse()];
        middle = [rail, (y1 + y2) / 2];
      }
      const route = points.map(xy);
      path.setAttribute("d", elbows(route, !outside && fork, !outside && join));
      if (head) {
        const tip = route.at(-1)!, base = toward(tip, route.at(-2)!, 7);
        const dx = (tip[1] - base[1]) / 2, dy = (tip[0] - base[0]) / 2;
        head.setAttribute("points", `${tip} ${base[0] - dx},${base[1] + dy} ${base[0] + dx},${base[1] - dy}`);
      }
      if (label) {
        const [x, y] = xy(middle);
        label.style.left = `${x}px`;
        label.style.top = `${y}px`;
      }
    }
  });
  draw.observe(canvas);
  for (const box of boxes.values()) draw.observe(box);
}

/** Draws a valid block into `el` and returns true. Invalid data leaves `el` untouched. */
export function drawDiagram(el: HTMLElement, value: unknown): boolean {
  const d = validate(value);
  if (!d) return false;
  const items = d.nodes.filter(n => n.detail !== undefined);
  const boxes = new Map(d.nodes.map(n => [n.id, node(n)]));
  const names = new Map(d.nodes.map(n => [n.id, n.label]));
  const links = d.edges.map(e => `${names.get(e.from)} to ${names.get(e.to)}${e.label ? ` (${e.label})` : ""}`);
  const root = part("div", "diagram");
  if (d.title) {
    const title = part("div", "answer-chart-title");
    title.append(part("strong", "", d.title));
    root.append(title);
  }
  const scroll = part("div", "diagram-scroll");
  scroll.tabIndex = 0;
  scroll.setAttribute("role", "region");
  scroll.setAttribute("aria-label", d.title || "Diagram");
  const graph = part("div", "diagram-graph");
  graph.setAttribute("role", items.length ? "group" : "img");
  graph.setAttribute("aria-label", [d.title || "Diagram", ...d.nodes.map(n => [n.label, n.sub].filter(Boolean).join(", ")), ...links].join(". "));
  connect(graph, d, boxes, el);
  scroll.append(graph);
  root.append(scroll);
  if (items.length) root.append(panel(items, boxes));
  if (d.note) root.append(part("div", "answer-label answer-note", d.note));
  el.append(root);
  return true;
}
