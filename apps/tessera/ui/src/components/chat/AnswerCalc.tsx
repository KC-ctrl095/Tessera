// The `calc` answer fence. Validate the whole program before creating any DOM.
import { createRoot, createUniqueId } from "solid-js";
import { insert } from "solid-js/web";
import { identifier, parseExpr, type Expr } from "../../lib/calcExpr";
import { number, object, strings, text, type Dict } from "./answerData";
import "../../styles/answer-calc.css";

type Unit = { prefix?: string; unit?: string };
type Input = { id: string; label: string } & (
  | { type: "toggle"; value: boolean }
  | { type: "choice"; value: number; options: { label: string; value: number }[] }
  | (Unit & { type: "range" | "number"; min: number; max: number; step?: number; value: number })
);
type Tone = "good" | "warn" | "bad";
type Rule = { when?: Expr; tone?: Tone };
type Output = Unit & { id?: string; label: string; expr: Expr; digits?: number; rules: Rule[] };
type Bar = { max: Expr; parts: { label: string; expr: Expr }[]; unit?: string };
type Calc = { title?: string; inputs: Input[]; outputs: Output[]; bar?: Bar; verdict?: (Rule & { text: string })[]; note?: string };

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new SyntaxError("Invalid calc");
}
// Fields a block doesn't define are ignored, as in the other answer blocks.
function fields(x: unknown, ..._keys: string[]): asserts x is Dict {
  requireValid(object(x));
}
function list(x: unknown, max: number, min = 1): unknown[] {
  requireValid(Array.isArray(x) && x.length >= min && x.length <= max);
  return x;
}
const label = (x: unknown, max: number): x is string => text(x, max) && !!x.trim();
const isTone = (x: unknown): x is Tone => x === "good" || x === "warn" || x === "bad";
const units = { unit: 12, prefix: 4 };

function validateInput(x: unknown): asserts x is Input {
  const keys = ["id", "label", "type", "value"];
  requireValid(object(x) && identifier(x.id) && label(x.label, 48));
  if (x.type === "toggle") {
    fields(x, ...keys);
    requireValid(typeof x.value === "boolean");
  } else if (x.type === "choice") {
    fields(x, ...keys, "options");
    const options = list(x.options, 6, 2).map(o => {
      fields(o, "label", "value");
      requireValid(label(o.label, 24) && number(o.value));
      return o.value;
    });
    requireValid(number(x.value) && options.includes(x.value) && new Set(options).size === options.length);
  } else {
    fields(x, ...keys, "min", "max", "step", "unit", "prefix");
    requireValid((x.type === "range" || x.type === "number") && strings(x, units) &&
      number(x.min) && number(x.max) && x.min < x.max && number(x.value) && x.min <= x.value && x.value <= x.max &&
      (x.step === undefined || (number(x.step) && x.step > 0)));
  }
}

function parseCalc(x: unknown): Calc {
  fields(x, "title", "inputs", "outputs", "bar", "verdict", "note");
  requireValid(strings(x, { title: 64, note: 220 }));
  const names = new Set<string>();
  const expr = (src: unknown) => parseExpr(src, names);
  const inputs = list(x.inputs, 8).map(input => {
    validateInput(input);
    requireValid(!names.has(input.id));
    names.add(input.id);
    return input;
  });
  const outputs = list(x.outputs, 6).map(o => {
    fields(o, "id", "label", "expr", "unit", "prefix", "digits", "tone");
    requireValid(label(o.label, 48) && strings(o, units) && (o.digits === undefined ||
      (number(o.digits) && Number.isInteger(o.digits) && o.digits >= 0 && o.digits <= 6)));
    const read = expr(o.expr);
    const rules = o.tone === undefined ? [] : isTone(o.tone) ? [{ tone: o.tone }] : list(o.tone, 4).map(pair => {
      requireValid(Array.isArray(pair) && pair.length === 2 && isTone(pair[1]));
      return { when: expr(pair[0]), tone: pair[1] };
    });
    if (o.id !== undefined) {
      requireValid(identifier(o.id) && !names.has(o.id));
      names.add(o.id);
    }
    return { id: o.id, label: o.label, expr: read, digits: o.digits, rules, ...unitFields(o) };
  });
  let bar: Bar | undefined;
  if (x.bar !== undefined) {
    fields(x.bar, "max", "parts", "unit");
    requireValid(strings(x.bar, { unit: 12 }));
    const parts = list(x.bar.parts, 5).map(p => {
      fields(p, "label", "expr");
      requireValid(label(p.label, 32));
      return { label: p.label, expr: expr(p.expr) };
    });
    bar = { max: expr(x.bar.max), parts, unit: x.bar.unit as string | undefined };
  }
  const verdict = x.verdict === undefined ? undefined : list(x.verdict, 4).map(v => {
    fields(v, "text", "tone", "when");
    requireValid(label(v.text, 140) && (v.tone === undefined || isTone(v.tone)));
    return { text: v.text, tone: v.tone, when: v.when === undefined ? undefined : expr(v.when) };
  });
  return { title: x.title as string | undefined, inputs, outputs, bar, verdict, note: x.note as string | undefined };
}

// After the shared optional-string guard, take only the display fields.
function unitFields(x: Dict): Unit { return { unit: x.unit as string | undefined, prefix: x.prefix as string | undefined }; }

const automatic = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const precise = new Intl.NumberFormat("en-US", { maximumFractionDigits: 20 });
function amount(n: number, format: Intl.NumberFormat, prefix = "") {
  if (!Number.isFinite(n)) return "–";
  const digits = Math.abs(n) >= 1e15 ? Math.abs(n).toExponential(6) : format.format(Math.abs(n));
  return (n < 0 && !/^0(\.0+)?$/.test(digits) ? "-" : "") + prefix + digits;
}
const suffix = (unit?: string) => unit === "%" ? unit : unit ? ` ${unit}` : "";

// All listeners belong to the controls themselves, not the slot. The preview's
// children can move into the transcript and be discarded without a cleanup hook.
function control(input: Input, set: (n: number) => void) {
  const caption = <span class="calc-label">{input.label}</span>;
  if (input.type === "choice") {
    const name = `calc-${createUniqueId()}`;
    return <div class="calc-row calc-choice">{caption}
      <div class="calc-segments" role="radiogroup" aria-label={input.label}>
        {input.options.map(o => <label>
          <input type="radio" name={name} value={o.value} checked={input.value === o.value} on:input={() => set(o.value)} />
          <span>{o.label}</span>
        </label>)}
      </div>
    </div>;
  }
  if (input.type === "toggle") {
    return <label class="calc-row calc-toggle">{caption}
      <input type="checkbox" role="switch" checked={input.value} on:input={e => set(e.currentTarget.checked ? 1 : 0)} />
    </label>;
  }
  const field = document.createElement("input");
  field.type = input.type;
  field.min = String(input.min);
  field.max = String(input.max);
  field.step = String(input.step ?? 1);
  field.value = String(input.value);
  field.setAttribute("aria-label", [input.label, input.prefix, input.unit].filter(Boolean).join(" "));
  if (input.type === "number") {
    // The step is for its arrows: any number within the limits counts.
    let good = input.value, fresh = false;
    const fits = () => field.value !== "" && field.valueAsNumber >= input.min && field.valueAsNumber <= input.max;
    // What isn't allowed changes nothing: the row says what is, and the results stay those of the last good number.
    field.oninput = () => {
      const wrong = !fits() && (field.value !== "" || field.validity.badInput);
      field.setAttribute("aria-invalid", String(wrong));
      allowed.hidden = !wrong;
      if (fits()) set((good = field.valueAsNumber));
    };
    field.onblur = () => { if (field.value === "" && !field.validity.badInput) field.value = String(good); };
    // A press into it is for another number: what is there is selected, once the press has put the cursor somewhere.
    field.onfocus = () => { fresh = true; field.select(); };
    field.onclick = () => { if (fresh) field.select(); fresh = false; };
    field.onkeydown = () => { fresh = false; };
    const allowed = <small class="calc-allowed" id={createUniqueId()} hidden>{amount(input.min, precise)} to {amount(input.max, precise)}</small> as HTMLElement;
    field.setAttribute("aria-describedby", allowed.id);
    return <label class="calc-row"><span class="calc-label">{input.label}{allowed}</span>
      <span class="calc-field">{input.prefix}{field}{input.unit}</span>
    </label>;
  }
  const display = (v: number) => amount(v, precise, input.prefix) + suffix(input.unit);
  let value!: HTMLSpanElement, fill!: HTMLSpanElement;
  const row = <label class="calc-range">
    <span class="calc-row">{caption}<span class="calc-current" ref={value} /></span>
    <span class="calc-slider"><span class="calc-rail"><span ref={fill} /></span>{field}</span>
    <span class="calc-limits"><span>{display(input.min)}</span><span>{display(input.max)}</span></span>
  </label>;
  const update = () => {
    const n = field.valueAsNumber;
    value.textContent = display(n);
    field.setAttribute("aria-valuetext", value.textContent);
    const ratio = (n - input.min) / (input.max - input.min);
    fill.style.width = `calc(8px + (100% - 16px) * ${ratio})`;
    set(n);
  };
  // The browser moves it to where a finger comes down, also one that only scrolls past. That counts once the finger pulls it sideways or
  // lifts there; until then it stays as it was.
  let held: { x: number; y: number; was: string; to: string } | undefined;
  const take = () => {
    if (!held) return;
    field.value = held.to;
    held = undefined;
    update();
  };
  field.oninput = () => {
    if (!held) return update();
    held.to = field.value;
    field.value = held.was;
  };
  field.onpointerdown = (e) => { held = e.pointerType === "mouse" ? undefined : { x: e.clientX, y: e.clientY, was: field.value, to: field.value }; };
  field.onpointermove = (e) => { if (held && Math.abs(e.clientX - held.x) > Math.max(6, Math.abs(e.clientY - held.y))) take(); };
  field.onpointerup = (e) => { if (held && Math.abs(e.clientY - held.y) < 10) take(); held = undefined; };
  field.onpointercancel = () => { held = undefined; };
  update();
  return row;
}

type Values = Map<string, number>;
type Update = (values: Values) => void;
function firstMatch(rules: Rule[], values: Values) {
  return rules.findIndex(rule => {
    const test = rule.when?.(values) ?? 1;
    return Number.isFinite(test) && test !== 0;
  });
}

function figure(o: Output, updates: Update[]) {
  const format = o.digits === undefined ? automatic : new Intl.NumberFormat("en-US", {
    minimumFractionDigits: o.digits, maximumFractionDigits: o.digits,
  });
  let stat!: HTMLDivElement, amountLine!: HTMLSpanElement, value!: HTMLSpanElement, unit!: HTMLElement;
  updates.push(values => {
    const n = o.expr(values);
    if (o.id) values.set(o.id, n);
    const tone = Number.isFinite(n) && o.rules[firstMatch(o.rules, values)]?.tone;
    stat.className = `answer-stat ${tone || "neutral"}`;
    value.textContent = amount(n, format, o.prefix);
    unit.textContent = Number.isFinite(n) ? suffix(o.unit) : "";
    // Give long amounts a smaller face without changing the figure's line height.
    amountLine.style.setProperty("--calc-chars", String(value.textContent.length + unit.textContent.length));
  });
  return <div ref={stat}>
    <div class="answer-label">{o.label}</div>
    <div class="answer-value"><span ref={amountLine}><span ref={value} /><small ref={unit} /></span></div>
  </div>;
}

function stack(bar: Bar, updates: Update[]) {
  const parts = bar.parts.map((part, i) => {
    const segment = document.createElement("span"), swatch = document.createElement("i"), value = document.createElement("span");
    const legend = <div>{swatch}<span>{part.label}</span>{value}</div>;
    function update(n: number, width: number) {
      segment.style.width = `${width}%`;
      segment.style.background = swatch.style.background = `var(--answer-c${i + 1})`;
      value.textContent = amount(n, automatic) + (Number.isFinite(n) ? suffix(bar.unit) : "");
    }
    return { segment, legend, update };
  });
  let track!: HTMLDivElement;
  updates.push(values => {
    const max = bar.max(values);
    const ns = bar.parts.map(p => p.expr(values));
    const total = ns.reduce((sum, n) => sum + Math.max(0, n), 0);
    const valid = max > 0 && Number.isFinite(max) && ns.every(Number.isFinite);
    // On overflow keep every part visible and mark the limit instead of
    // painting the last part red and dropping everything after it.
    const scale = Math.max(max, total);
    parts.forEach((p, i) => p.update(ns[i], valid ? Math.max(0, ns[i]) / scale * 100 : 0));
    track.classList.toggle("over", valid && total > max);
    if (valid) track.style.setProperty("--limit", `${max / scale * 100}%`);
    track.setAttribute("aria-label", valid ? `${amount(total, automatic)} of ${amount(max, automatic)}${suffix(bar.unit)}` : "–");
  });
  return <div class="calc-bar">
    <div class="calc-track" role="img" ref={track}>{parts.map(p => p.segment)}</div>
    <div class="calc-legend">{parts.map(p => p.legend)}</div>
  </div>;
}

function verdict(rules: NonNullable<Calc["verdict"]>, updates: Update[]) {
  let line!: HTMLDivElement, words!: HTMLSpanElement, mark!: SVGPathElement;
  updates.push(values => {
    const rule = rules[firstMatch(rules, values)];
    line.className = `calc-verdict ${rule?.tone ?? ""}`;
    words.textContent = rule?.text ?? "";
    mark.setAttribute("d", !rule ? "" : rule.tone === "bad" ? "M4 4l8 8m0-8-8 8" : rule.tone === "warn"
      ? "M8 1.5 15 14H1ZM8 6v3m0 2.5v.1" : "M2.5 8.5l3.5 3.4 7.5-8");
  });
  return <div class="calc-message">
    {/* Share the same grid cell so a longer alternate verdict never shifts the transcript. */}
    {rules.map(r => <span aria-hidden="true">{r.text}</span>)}
    <div ref={line}><svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path ref={mark} /></svg><span ref={words} /></div>
  </div>;
}

function render(calc: Calc) {
  const values: Values = new Map();
  const updates: Update[] = [];
  const refresh = () => updates.forEach(update => update(values));
  const controls = calc.inputs.map(input => {
    values.set(input.id, Number(input.value));
    return control(input, n => { values.set(input.id, n); refresh(); });
  });
  const figures = calc.outputs.map(o => figure(o, updates));
  const bar = calc.bar && stack(calc.bar, updates);
  const message = calc.verdict && verdict(calc.verdict, updates);
  refresh();
  return <div class="calc-body">
    {calc.title && <div class="answer-chart-title"><strong>{calc.title}</strong></div>}
    <div class="calc-inputs">{controls}</div>
    <div aria-live="polite" aria-atomic="true">
      <div class="answer-grid">{figures}</div>
      {bar}{message}
    </div>
    {calc.note && <div class="calc-note">{calc.note}</div>}
  </div>;
}

/** Draws a valid block into `el` and returns true. Returns false, leaving `el` untouched, for anything else. */
export function drawCalc(el: HTMLElement, value: unknown): boolean {
  let calc: Calc;
  try { calc = parseCalc(value); } catch { return false; }
  createRoot(dispose => { insert(el, render(calc)); dispose(); });
  return true;
}
