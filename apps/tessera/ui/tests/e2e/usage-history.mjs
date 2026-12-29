// Settings → Usage as a stock view: 400 days of history, and years of it on a folded phone.
// The columns are hours, days, weeks, months or years, never too thin to hit; any day is three taps from All; the
// numbers of a column are the sum of the rows sent to the server; a finger slides along, two fingers zoom, the strip
// under the chart is all of it; the keyboard alone does the same.
import { MOCK, check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";
import { DATE, columns, inView, settle } from "./usage-cols.mjs";

const two = (n) => String(n).padStart(2, "0");
const keyOf = (d) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
/** `at` o'clock, `n` days before `now`. */
const ago = (n, at = 12, now = Date.now()) => {
  const d = new Date(now);
  d.setHours(Math.floor(at), Math.round((at % 1) * 60), 0, 0);
  d.setDate(d.getDate() - n);
  return d;
};
const MODELS = ["claude-opus-5-5", "claude-haiku-4-5-20251001", "claude-fable-6"];
/** A request at `when` (never ahead of now). */
const row = (when, k, input, now = Date.now(), more = {}) => {
  const at = new Date(Math.min(when.getTime(), now - 1000));
  return { ts: at.getTime(), day: keyOf(at), hour: at.getHours(), provider: "claude-code", model: MODELS[k], input, output: 500, ...more };
};
/** `days` of use up to today: the day `n` days ago has `n % 3 + 1` requests at noon, one a model. */
const rowsOf = (days, { now = Date.now(), skip = () => false } = {}) => {
  const rows = [];
  for (let n = days - 1; n >= 0; n--) if (!skip(n)) for (let k = 0; k <= n % 3; k++) rows.push(row(ago(n, 12 + k / 60, now), k, 100_000 * (1 + (n % 7)) * (k + 1), now));
  return rows;
};
/** The mock's history becomes exactly these rows. */
const serve = async (rows, extra = "") => {
  await mock(`/__mock/reset?usage=rows${extra}`);
  if (rows.length) await fetch(MOCK + "/__mock/usage-row", { method: "POST", body: JSON.stringify(rows) });
  return rows;
};
/** The rows of the days from `a` to `b` (both count), and their exact tokens. */
const between = (rows, a, b = a) => rows.filter((r) => r.day >= keyOf(a) && r.day <= keyOf(b));
const tokensOf = (rows) => rows.reduce((n, r) => n + r.input + r.output, 0);
const count = (text) => Number((text ?? "").replace(/\D/g, "") || NaN);

/** The first and last day a date line names: "Today", "Sat, Nov 21", "Nov 17 – 23", "Dec 24 – Jan 31, 2026", "November 2026", "2025". */
const daysNamed = (text, now = Date.now()) => {
  const year = new Date(now).getFullYear();
  if (/^Today/.test(text)) return [ago(0, 0, now), ago(0, 0, now)];
  let m = text.match(/^(\d{4})$/);
  if (m) return [new Date(+m[1], 0, 1), new Date(+m[1], 11, 31)];
  m = text.match(/^([A-Z][a-z]+) (\d{4})$/);
  if (m) {
    const a = new Date(`${m[1]} 1, ${m[2]}`);
    return [a, new Date(a.getFullYear(), a.getMonth() + 1, 0)];
  }
  const parts = text.replace(/^[A-Z][a-z]{2}, /, "").split(/\s*[–-]\s*/);
  const first = parts[0].match(/([A-Z][a-z]{2}) (\d{1,2})(?:, (\d{4}))?/);
  if (!first) return [null, null];
  // An hour of a day ("Nov 21, 3 – 4 PM") names that day alone; "Nov 17 – 23, 2025" its year once.
  const last = /\b[AP]M\b/.test(text) ? null : parts[1]?.match(/(?:([A-Z][a-z]{2}) )?(\d{1,2})(?:, (\d{4}))?/);
  const y = first[3] ?? last?.[3] ?? year;
  const a = new Date(`${first[1]} ${first[2]}, ${y}`);
  const b = last && new Date(`${last[1] ?? first[1]} ${last[2]}, ${last[3] ?? y}`);
  // Over New Year only the end says its year.
  if (b && b < a && !first[3]) a.setFullYear(a.getFullYear() - 1);
  return [a, b ?? a];
};
/** The hour a date line names, if it does: "Today, 3 – 4 PM" → 15. */
const hourNamed = (text) => {
  const m = text.match(/(\d{1,2})\s*([AP]M)?\s*[–-]\s*\d{1,2}\s*([AP]M)/);
  return m ? (+m[1] % 12) + ((m[2] ?? m[3]) === "PM" ? 12 : 0) : null;
};
/** The rows a date line stands for. */
const rowsNamed = (rows, text, now = Date.now()) => {
  const [a, b] = daysNamed(text, now), hour = hourNamed(text);
  return a ? between(rows, a, b).filter((r) => hour === null || r.hour === hour) : [];
};
const daysFrom = (a, b) => Math.round((b - a) / 86_400_000) + 1;

const SIZES = { cover: [344, 882, true, 2.625], fold: [693, 769, true, 2], phone: [412, 915, true, 2.625], tab: [1316, 822, true, 1.5], desk: [1440, 900, false, 1], win: [1536, 864, false, 1.25] };
const RANGES = ["1D", "1W", "1M", "3M", "1Y", "All"];
const LENGTH = { "1D": 1, "1W": 7, "1M": 30, "3M": 91, "1Y": 365 };
/** A device of its own: nothing of Usage kept from before. `back`: its clock is that many days behind. */
const dev = async (size, name, back = 0) => {
  const [w, h, touch, dpr] = SIZES[size];
  const p = await device();
  if (back)
    await p.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => { const D = Date, off = ${-back * 86_400_000}; globalThis.Date = class extends D { constructor(...a) { super(...(a.length ? a : [D.now() + off])); } static now() { return D.now() + off; } }; })()`,
    });
  await p.viewport(w, h, touch, dpr);
  await signIn(p, `Usage ${name} ${size}`);
  await p.theme("dark");
  p.touchscreen = touch;
  return p;
};
/** How many days back the clock must go for `test(today)` to hold. */
const backTo = (test) => {
  for (let back = 0; back < 1500; back++) if (test(ago(back))) return back;
  throw new Error("no such day");
};

const openSettings = (p) => p.eval(`__mod('lib/ui.ts').then(u => { u.setDrawerOpen?.(false); u.openSettings('usage'); })`);
const open = async (p, ready = ".usage .usage-plot svg") => {
  await openSettings(p);
  await p.waitFor(`document.querySelector('${ready}')`, 15000);
  await settle(p);
};
const range = async (p, name) => {
  await p.clickText(".usage-ranges button", name);
  await settle(p);
};
const measure = async (p, name) => {
  await p.clickText(".usage-chart-bar .segmented button", name);
  await settle(p);
};
const look = (p) =>
  p.eval(`(() => {
    const q = (s) => document.querySelector(s), svg = q('.usage-plot svg');
    const kpi = (label) => [...document.querySelectorAll('.usage .kpi')].find((k) => k.querySelector('.kpi-label').textContent === label);
    const table = [...document.querySelectorAll('.usage-table-models tbody tr')];
    return { value: q('.usage-read-value strong')?.textContent, when: q('.usage-when-text') && ${DATE}, unit: svg?.dataset.unit,
      open: q('.usage-open')?.textContent.trim() ?? null, back: q('.usage-back')?.getAttribute('aria-label') ?? null,
      range: q('.usage-ranges button[aria-checked="true"]')?.textContent.trim() ?? null,
      requests: kpi('Requests')?.querySelector('.kpi-value').textContent, tokens: kpi('All tokens')?.title,
      byModel: table.reduce((n, tr) => n + Number(tr.cells[1].textContent.replace(/\\D/g, '')), 0),
      strip: !!q('.usage-strip'), settings: !!q('.usage'), tip: !!q('.usage-tip') };
  })()`);
/** A finger or the mouse on a column, and what follows. */
const tap = async (p, c) => {
  await (p.touchscreen ? p.tap(c.x, c.y) : p.mouse(c.x, c.y));
  await settle(p);
};
const press = async (p, selector) => {
  await p.click(selector);
  await settle(p);
};
const key = async (p, name, shift = false) => {
  const codes = { ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35, Enter: 13, Escape: 27, "+": 187, "-": 189 };
  await p.key(name, { "+": "Equal", "-": "Minus" }[name] ?? name, shift ? 8 : 0, codes[name]);
  await settle(p);
};
const fingers = (p, type, points = []) => p.send("Input.dispatchTouchEvent", { type, touchPoints: points });
const frames = (p) => p.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
const wheel = async (p, at, deltaX, deltaY, ctrl = false) => {
  await p.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: at.x, y: at.y, deltaX, deltaY, modifiers: ctrl ? 2 : 0 });
  await settle(p);
};
/** A mouse drag from one point to another, button held. */
const drag = async (p, from, to) => {
  await p.down(from.x, from.y);
  for (let i = 1; i <= 8; i++) await p.move(from.x + ((to.x - from.x) * i) / 8, from.y + ((to.y - from.y) * i) / 8);
  await p.up(to.x, to.y);
  await settle(p);
};
const scrolled = (p) => p.eval(`document.querySelector('.usage').closest('.settings-body').scrollTop`);
/** What the page says about the time shown, or about the picked column, is what the rows of those days add up to. */
const agrees = async (p, rows, message, now = Date.now()) => {
  const s = await look(p), want = rowsNamed(rows, s.when, now);
  return check(count(s.requests) === want.length && s.byModel === want.length && count(s.tokens) === tokensOf(want), message, { when: s.when, requests: s.requests, models: s.byModel, tokens: s.tokens, want: want.length, wantTokens: tokensOf(want) });
};
/** The words under the columns and beside them: none on another, none cut off. */
const words = (p) =>
  p.eval(`(() => {
    const plot = document.querySelector('.usage-plot').getBoundingClientRect(), bad = [];
    const texts = [...document.querySelectorAll('.usage-plot text.usage-tick')].map((t) => ({ t: t.textContent, at: t.getAttribute('text-anchor'), r: t.getBoundingClientRect() }));
    const under = texts.filter((x) => x.at === 'middle').sort((a, b) => a.r.left - b.r.left);
    under.forEach((x, i) => {
      if (x.r.left < plot.left - 0.5 || x.r.right > plot.right + 0.5) bad.push('cut off: ' + x.t);
      if (i && x.r.left < under[i - 1].r.right + 2) bad.push('touching: ' + under[i - 1].t + ' ' + x.t);
    });
    for (const x of texts.filter((x) => x.at === 'end')) if (x.r.left < plot.left - 0.5) bad.push('scale cut off: ' + x.t);
    return { bad, under: under.map((x) => x.t) };
  })()`);
/** The big number and the date line, whole (never "…"). */
const cutShort = (p) => p.eval(`['.usage-when-text', '.usage-read-value'].map((s) => document.querySelector(s)).filter((e) => e.scrollWidth > e.clientWidth).map((e) => e.textContent)`);
/** Where everything of the page is that should hold still. */
const places = (p, selectors) => p.eval(`${JSON.stringify(selectors)}.map((s) => { const r = document.querySelector(s)?.getBoundingClientRect(); return r ? s + ' ' + r.top.toFixed(1) + ' ' + r.height.toFixed(1) : s + ' none'; }).join(', ')`);
const colours = (p) => p.eval(`[...document.querySelectorAll('.usage-models li')].map((li) => [li.querySelector('.usage-models-name').textContent, getComputedStyle(li.querySelector('.usage-swatch')).backgroundColor])`);

run(async () => {
  const noErrors = (p, name) => check(p.errors.length === 0, `${name}: no errors in the page`, p.errors);
  const done = async (p, name) => {
    noErrors(p, name);
    await p.close();
  };

  // ── a first visit: 1D has its hours, and only today's numbers ──
  for (const [name, days] of [["a long history", 400], ["the first day of use", 1]]) {
    const rows = await serve(rowsOf(days));
    const today = between(rows, ago(0));
    const p = await dev("fold", `first visit ${days}`);
    await open(p);
    await range(p, "1D");
    const s = await look(p), cols = await columns(p);
    check(s.unit === "hour" && s.when === "Today" && cols.length === 24, `${name}, first visit: 1D shows today's 24 hours`, { unit: s.unit, when: s.when, columns: cols.length });
    check(count(s.requests) === today.length && s.byModel === today.length, `${name}, first visit: …and what is under it is today's alone`, { requests: s.requests, models: s.byModel, today: today.length, all: rows.length });
    await done(p, name);
  }

  // ── 400 days: every range in columns that fit the screen, and the numbers are the rows' ──
  const UNITS = { cover: ["hour", "day", "day", "week", "month", "month"], fold: ["hour", "day", "day", "week", "week", "week"], desk: ["hour", "day", "day", "day", "week", "week"] };
  for (const size of ["cover", "fold", "desk"]) {
    const rows = await serve(rowsOf(400));
    const p = await dev(size, "ranges");
    await open(p);
    check((await look(p)).range === "1M", `${size}: the first visit shows a month`);
    await measure(p, "Requests");
    for (const [i, r] of RANGES.entries()) {
      await range(p, r);
      const s = await look(p), cols = await inView(p), [a, b] = daysNamed(s.when);
      check(s.unit === UNITS[size][i] && s.range === r, `${size} ${r}: columns are ${UNITS[size][i]}s`, { unit: s.unit, range: s.range, plot: Math.round(cols[0].width) });
      check(cols.every((c) => c.w >= 5), `${size} ${r}: no column under 5 px`, cols.filter((c) => c.w < 5).map((c) => [c.when, c.w]).slice(0, 4));
      check(a && keyOf(a) === keyOf(ago((LENGTH[r] ?? 400) - 1)) && keyOf(b) === keyOf(ago(0)), `${size} ${r}: the date line names the days shown`, s.when);
      await agrees(p, rows, `${size} ${r}: …and what is under the chart is theirs`);
      const wrong = cols.filter((c) => count(c.value) !== rowsNamed(rows, c.when).length);
      check(wrong.length === 0, `${size} ${r}: each column's number is the sum of its rows`, wrong.slice(0, 3).map((c) => [c.when, c.value, rowsNamed(rows, c.when).length]));
    }
    await done(p, `${size} ranges`);
  }

  // ── any day of the 400 is three taps from All ──
  for (const size of ["cover", "fold", "desk"]) {
    const rows = await serve(rowsOf(400));
    const p = await dev(size, "three taps");
    await open(p);
    await measure(p, "Requests");
    await range(p, "All");
    const all = await inView(p), some = size === "cover" ? all : all.filter((_, i) => i % 9 === 0 || i === all.length - 1);
    const bad = [];
    for (const column of some) {
      const at = (await inView(p)).find((c) => c.when === column.when);
      await tap(p, at);
      const picked = await look(p);
      if (picked.when !== column.when || !picked.open) bad.push([column.when, "first tap", picked.when, picked.open]);
      await tap(p, at);
      const inside = await inView(p), [a, b] = daysNamed(column.when), want = [];
      for (let d = new Date(a); d <= b && d <= new Date(); d.setDate(d.getDate() + 1)) want.push(keyOf(d));
      const got = inside.map((c) => daysNamed(c.when)[0]).map((d) => d && keyOf(d));
      // (On a Monday the running week is that one day: it opens to its hours, and there is nothing further in.)
      if (want.length === 1) {
        if (got.length !== 24 || got.some((k) => k !== want[0])) bad.push([column.when, "hours inside", got.length, got[0]]);
        await press(p, ".usage-back");
        continue;
      }
      if (got.join() !== want.join()) bad.push([column.when, "days inside", got.length, want.length, got[0], want[0]]);
      if (inside.some((c) => c.w < 5)) bad.push([column.when, "thin", Math.min(...inside.map((c) => c.w))]);
      const day = inside[Math.floor(inside.length / 2)];
      await tap(p, day);
      const s = await look(p);
      if (s.when !== day.when || count(s.requests) !== rowsNamed(rows, day.when).length) bad.push([column.when, "third tap", day.when, s.when, s.requests]);
      await press(p, ".usage-back");
      await press(p, ".usage-back");
    }
    const end = await look(p);
    check(bad.length === 0, `${size}: every column of All opens to its days, and any of them is a third tap (${some.length} of ${all.length} tried)`, bad.slice(0, 4));
    check(end.range === "All" && !end.back && !end.open, `${size}: × leads back to All`, end);
    await done(p, `${size} three taps`);
  }

  // ── years on a folded phone ──
  for (const [days, unit] of [[1100, "month"], [1826, "year"]]) {
    const rows = await serve(rowsOf(days));
    const p = await dev("cover", `${days} days`);
    await open(p);
    await measure(p, "Requests");
    await range(p, "All");
    const s = await look(p), cols = await inView(p), w = await words(p);
    check(s.unit === unit && cols.every((c) => c.w >= 5), `${days} days on the cover screen: ${unit} columns, none under 5 px`, { unit: s.unit, thin: cols.filter((c) => c.w < 5).length, least: Math.min(...cols.map((c) => c.w)) });
    check(w.bad.length === 0 && w.under.filter((t) => /^\d{4}$/.test(t)).length >= 2, `${days} days on the cover screen: the years stay readable`, w);
    await agrees(p, rows, `${days} days: what is under the chart is all of them`);
    await tap(p, cols[1]);
    await agrees(p, rows, `${days} days: …and a picked ${unit}'s numbers are its rows'`);
    await done(p, `${days} days`);
  }

  // ── a period that begins with a sliver of a week or month: it goes with the column after it ──
  for (const [name, r, back] of [
    ["a year that begins on a month's last day", "1Y", backTo((t) => new Date(t.getFullYear(), t.getMonth(), t.getDate() - 363).getDate() === 1)],
    ["three months that begin on a Sunday", "3M", backTo((t) => new Date(t.getFullYear(), t.getMonth(), t.getDate() - 90).getDay() === 0)],
  ]) {
    const now = Date.now() - back * 86_400_000;
    const rows = await serve(rowsOf(420, { now }));
    const p = await dev("cover", name, back);
    await open(p);
    await measure(p, "Requests");
    await range(p, r);
    const s = await look(p), cols = await inView(p);
    check(cols.every((c) => c.w >= 5), `${name}: no column under 5 px`, cols.filter((c) => c.w < 5).map((c) => [c.when, c.w]));
    await tap(p, cols[0]);
    const first = await look(p);
    check(daysNamed(cols[0].when, now)[0] && keyOf(daysNamed(cols[0].when, now)[0]) === keyOf(daysNamed(s.when, now)[0]) && count(first.requests) === rowsNamed(rows, cols[0].when, now).length, `${name}: the first column starts with the period and counts its days`, { column: cols[0].when, shown: s.when, picked: first.when, requests: first.requests });
    await done(p, name);
  }

  // ── a finger: slides along, picks on lifting, up and down scrolls the page, two fingers zoom ──
  {
    const rows = await serve(rowsOf(400));
    const p = await dev("cover", "finger");
    await open(p);
    let cols = await inView(p);
    const seen = [];
    // (Past the few pixels a browser waits for before it calls it a move; moves arrive with the next frames.)
    await fingers(p, "touchStart", [{ x: cols[1].x, y: cols[1].y }]);
    for (let i = 3; i <= 20; i++) {
      await fingers(p, "touchMove", [{ x: cols[i].x, y: cols[i].y }]);
      await frames(p);
      seen.push(await p.eval(DATE));
    }
    await fingers(p, "touchEnd");
    await settle(p);
    let s = await look(p);
    check(seen.every((w, k) => w === cols[3 + k].when), "a finger sliding along: the date follows it", seen.map((w, k) => [w, cols[3 + k].when]).filter(([a, b]) => a !== b).slice(0, 3));
    check(s.when === cols[20].when && s.open === "Show hours" && s.unit === "day", "lifting it picks that column and no more", s);
    await agrees(p, rows, "…and what is under the chart is that day's");
    cols = await inView(p);
    await fingers(p, "touchStart", [{ x: cols[14].x, y: cols[14].y }]);
    for (let i = 16; i <= 20; i++) await fingers(p, "touchMove", [{ x: cols[i].x, y: cols[i].y }]);
    await fingers(p, "touchEnd");
    await settle(p);
    s = await look(p);
    check(s.when === cols[20].when && s.unit === "day", "sliding onto the picked column doesn't open it", s);
    cols = await inView(p);
    const before = await scrolled(p);
    await fingers(p, "touchStart", [{ x: cols[10].x, y: cols[10].y }]);
    for (let k = 1; k <= 8; k++) {
      await fingers(p, "touchMove", [{ x: cols[10].x, y: cols[10].y - k * 30 }]);
      await sleep(16);
    }
    await fingers(p, "touchEnd");
    await sleep(600);
    const after = await scrolled(p);
    s = await look(p);
    check(after > before + 100 && s.when === cols[20].when, "a finger going up scrolls the page and picks nothing", { before, after, when: s.when });
    await press(p, ".usage-back");
    cols = await inView(p);
    const mid = cols[Math.floor(cols.length / 2)];
    const apart = (d, dx = 0) => [{ x: mid.x - d + dx, y: mid.y, id: 0 }, { x: mid.x + d + dx, y: mid.y, id: 1 }];
    const pinch = async (path) => {
      await fingers(p, "touchStart", path[0]);
      for (const points of path.slice(1)) await fingers(p, "touchMove", points);
      await fingers(p, "touchEnd");
      await settle(p);
      const x = await look(p), [a, b] = daysNamed(x.when);
      return { ...x, days: a && daysFrom(a, b), a, b };
    };
    const zoomed = await pinch([30, 45, 60, 75, 90].map((d) => apart(d)));
    check(zoomed.days < 20 && zoomed.days >= 5 && zoomed.range === null && zoomed.unit === "day", "two fingers moving apart zoom in", zoomed);
    const out = await pinch([90, 75, 60, 45, 30].map((d) => apart(d)));
    check(out.days > zoomed.days * 2, "…and together zoom out", { from: zoomed.days, to: out.days });
    const moved = await pinch([0, 20, 40, 60, 80].map((dx) => apart(40, dx)));
    check(moved.b < out.b && Math.abs(moved.days - out.days) <= 8, "two fingers moved sideways go back in time", { before: out.when, after: moved.when });
    await done(p, "a finger");
  }

  // ── the mouse: hovering names a column, dragging and the wheel move and zoom, the page still scrolls ──
  {
    const rows = await serve(rowsOf(400));
    const p = await dev("desk", "mouse");
    await open(p);
    let cols = await inView(p);
    await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: cols[10].x, y: cols[10].y });
    await sleep(200);
    let s = await look(p);
    check(s.when === cols[10].when && !s.tip && !s.open, "hovering a column names it up top, no tooltip", s);
    const start = await scrolled(p);
    await wheel(p, cols[10], 0, 240);
    s = await look(p);
    check((await scrolled(p)) > start && s.range === "1M", "the wheel scrolls the page", { start, range: s.range });
    cols = await inView(p);
    await wheel(p, cols[10], -300, 0);
    s = await look(p);
    let [a, b] = daysNamed(s.when);
    check(b < ago(3) && s.range === null, "the wheel sideways goes back in time", s.when);
    await agrees(p, rows, "…and what is under the chart is that time's");
    const days = daysFrom(a, b);
    cols = await inView(p);
    await wheel(p, cols[Math.floor(cols.length / 2)], 0, -120, true);
    s = await look(p);
    [a, b] = daysNamed(s.when);
    check(daysFrom(a, b) < days, "Ctrl and the wheel zoom", { from: days, when: s.when });
    await range(p, "1M");
    cols = await inView(p);
    await drag(p, { x: cols[5].x, y: cols[5].y }, { x: cols[20].x, y: cols[20].y });
    s = await look(p);
    [a, b] = daysNamed(s.when);
    check(b < ago(10) && b > ago(30) && daysFrom(a, b) === 30 && !s.open, "dragging goes back in time by what was dragged", s.when);
    await done(p, "the mouse");
  }

  // ── ‹ › and × ──
  {
    const rows = await serve(rowsOf(400));
    const p = await dev("desk", "buttons");
    await open(p);
    const cols = await inView(p);
    await tap(p, cols[10]);
    await press(p, `[aria-label="Previous day"]`);
    let s = await look(p);
    check(s.when === cols[9].when, "‹ picks the column before", s.when);
    await press(p, `[aria-label="Next day"]`);
    await press(p, `[aria-label="Next day"]`);
    s = await look(p);
    check(s.when === cols[11].when, "› the one after", s.when);
    await press(p, ".usage-back");
    s = await look(p);
    check(s.range === "1M" && !s.open && !s.back, "× shows the whole time again", s);
    await press(p, `[aria-label="Earlier"]`);
    s = await look(p);
    let [a, b] = daysNamed(s.when);
    // (The 30 days before, or the month before when these begin on its first.)
    check(keyOf(b) === keyOf(ago(30)) && daysFrom(a, b) >= 28 && daysFrom(a, b) <= 31, "‹ with nothing picked shows the days before", s.when);
    await agrees(p, rows, "…with their numbers");
    await press(p, `[aria-label="Later"]`);
    s = await look(p);
    check(s.range === "1M" && (await p.eval(`document.querySelector('[aria-label="Later"]').disabled`)), "› comes back, and ends today", s);
    const first = await inView(p);
    await tap(p, first[0]);
    await press(p, `[aria-label="Previous day"]`);
    s = await look(p);
    check(keyOf(daysNamed(s.when)[0]) === keyOf(ago(30)) && s.open === "Show hours", "‹ on the first column takes the chart along", s.when);
    await range(p, "1Y");
    await press(p, `[aria-label="Earlier"]`);
    s = await look(p);
    [a, b] = daysNamed(s.when);
    check(keyOf(a) === keyOf(ago(399)) && (await p.eval(`document.querySelector('[aria-label="Earlier"]').disabled`)), "‹ ends at the first use", s.when);
    await done(p, "the buttons");
  }

  // ── the strip: the whole history ──
  {
    for (const [days, shown] of [[36, false], [37, true]]) {
      await serve(rowsOf(days));
      const p = await dev("desk", `strip ${days}`);
      await open(p);
      check((await look(p)).strip === shown, `${days} days of history: ${shown ? "the strip is there" : "no strip"}`);
      await done(p, `strip ${days}`);
    }
    for (const size of ["desk", "fold"]) {
      const rows = await serve(rowsOf(400));
      const p = await dev(size, "strip");
      await open(p);
      const strip = () => p.eval(`(() => { document.querySelector('.usage-strip').scrollIntoView({ block: 'center' }); const s = document.querySelector('.usage-strip').getBoundingClientRect(), f = document.querySelector('.usage-strip-frame').getBoundingClientRect(); return { left: s.left, width: s.width, y: s.top + s.height / 2, from: f.left, to: f.right }; })()`);
      const pull = async (from, to, y) => {
        if (!p.touchscreen) return drag(p, { x: from, y }, { x: to, y });
        await fingers(p, "touchStart", [{ x: from, y }]);
        for (let i = 1; i <= 8; i++) await fingers(p, "touchMove", [{ x: from + ((to - from) * i) / 8, y }]);
        await fingers(p, "touchEnd");
        await settle(p);
      };
      const span = async () => {
        const s = await look(p), [a, b] = daysNamed(s.when);
        return { when: s.when, a, b, days: a && daysFrom(a, b), range: s.range };
      };
      let f = await strip();
      await pull((f.from + f.to) / 2, (f.from + f.to) / 2 - f.width * 0.4, f.y);
      const moved = await span();
      check(moved.b < ago(120) && Math.abs(moved.days - 30) <= 1 && moved.range === null, `${size}: pulling the frame along the strip moves the time shown`, moved);
      await agrees(p, rows, `${size}: …and the numbers are that time's`);
      // Three months are wide enough to take hold of by an end, also with a finger.
      await range(p, "3M");
      f = await strip();
      await pull(f.from + 1, f.from - f.width * 0.2, f.y);
      const longer = await span();
      check(keyOf(longer.b) === keyOf(ago(0)) && longer.days > 130, `${size}: pulling its left end shows more, still up to today`, longer);
      f = await strip();
      await pull(f.left + 2, f.left + 2, f.y);
      const start = await span();
      check(keyOf(start.a) === keyOf(ago(399)), `${size}: a tap at the strip's start goes to the first use`, start);
      f = await strip();
      await pull(f.left + f.width - 2, f.left + f.width - 2, f.y);
      const end = await span();
      check(keyOf(end.b) === keyOf(ago(0)), `${size}: …and one at its end back to today`, end);
      await done(p, `${size} strip`);
    }
  }

  // ── the hours of a day ──
  {
    const rows = rowsOf(10);
    for (const [at, k] of [[9 + 5 / 60, 0], [9 + 20 / 60, 1], [14 + 10 / 60, 2], [23.5, 0]]) rows.push(row(ago(3, at), k, 777));
    await serve(rows);
    const p = await dev("cover", "hours");
    await open(p);
    await measure(p, "Requests");
    await range(p, "1W");
    let cols = await inView(p);
    const day = cols.find((c) => keyOf(daysNamed(c.when)[0]) === keyOf(ago(3)));
    await tap(p, day);
    await press(p, ".usage-open");
    let s = await look(p);
    cols = await inView(p);
    check(s.unit === "hour" && cols.length === 24 && cols.every((c) => c.w >= 5), "a picked day opens to its 24 hours", { unit: s.unit, columns: cols.length });
    check(cols.every((c) => !c.when.includes("/")) && /, 11\s*PM\s*–\s*12\s*AM$/.test(cols.at(-1).when), "…each named by its hours alone, the last one too", cols.slice(-2).map((c) => c.when));
    await agrees(p, rows, "…with the day's numbers under them");
    const wrong = cols.filter((c) => count(c.value) !== rowsNamed(rows, c.when).length);
    check(wrong.length === 0, "each hour's number is its rows'", wrong.slice(0, 3).map((c) => [c.when, c.value]));
    await tap(p, cols[9]);
    s = await look(p);
    check(count(s.requests) === 2 && !s.open, "a picked hour: its two requests, and nothing further to open", s);
    await agrees(p, rows, "…and their tokens");
    await tap(p, cols[0]);
    check(await p.eval(`document.querySelector('[aria-label="Previous hour"]').disabled`), "‹ stays within the day");
    await press(p, ".usage-back");
    await press(p, ".usage-back");
    s = await look(p);
    check(s.range === "1W" && s.unit === "day", "× and × lead back to the week", s);
    await done(p, "the hours of a day");
  }

  // ── an hour of today that is over (between midnight and two there is none with one after it) ──
  if (new Date().getHours() >= 2) {
    const at = new Date().getHours() - 2, rows = [row(ago(0, at + 0.5), 0, 777), row(ago(0, at + 1.5), 1, 777)];
    await serve(rows);
    const p = await dev("phone", "today's hours");
    await open(p);
    await measure(p, "Requests");
    await range(p, "1D");
    await tap(p, (await inView(p))[at]);
    await agrees(p, rows, "a picked hour of today: its own model under it, not those since");
    await done(p, "an hour of today");
  }

  // ── the keyboard alone ──
  {
    const rows = await serve(rowsOf(400));
    const p = await dev("desk", "keys");
    await open(p);
    await p.eval(`document.querySelector('.usage-plot svg').focus()`);
    const when = async () => (await look(p)).when;
    const day = (w) => keyOf(daysNamed(w)[0]);
    await key(p, "ArrowLeft");
    check((await when()) === "Today", "the arrow keys pick a column, the last one first", await when());
    await key(p, "ArrowLeft");
    check(day(await when()) === keyOf(ago(1)), "← the one before", await when());
    await key(p, "ArrowRight");
    await key(p, "ArrowRight");
    check((await when()) === "Today", "→ the one after, not past today", await when());
    await key(p, "Home");
    check(day(await when()) === keyOf(ago(29)), "Home the first shown", await when());
    await key(p, "End");
    check((await when()) === "Today", "End the last", await when());
    await key(p, "Enter");
    let s = await look(p);
    check(s.unit === "hour" && s.back === "Back", "Enter looks inside", s);
    await key(p, "Escape");
    s = await look(p);
    check(s.settings && s.unit === "day" && s.range === "1M", "Escape comes back out", s);
    await p.eval(`document.querySelector('.usage-plot svg').focus()`);
    await key(p, "-");
    let [a, b] = daysNamed(await when());
    const out = daysFrom(a, b);
    await key(p, "+");
    [a, b] = daysNamed(await when());
    check(out > 40 && daysFrom(a, b) < out - 10, "− zooms out, + back in", { out, then: daysFrom(a, b) });
    await range(p, "1M");
    await p.eval(`document.querySelector('.usage-plot svg').focus()`);
    await key(p, "ArrowLeft", true);
    [a, b] = daysNamed(await when());
    check(keyOf(b) === keyOf(ago(30)) && daysFrom(a, b) >= 28 && daysFrom(a, b) <= 31, "Shift and ← go to the days before", await when());
    await range(p, "1M");
    await p.eval(`document.querySelector('.usage-plot svg').focus()`);
    await key(p, "ArrowLeft");
    await key(p, "ArrowLeft", true);
    s = await look(p);
    [a, b] = daysNamed(s.when);
    check(a && daysFrom(a, b) >= 28 && daysFrom(a, b) <= 31 && keyOf(b) === keyOf(ago(30)) && !s.open && !s.back, "…and let go of a picked day they leave behind", s);
    await agrees(p, rows, "…with the numbers of the days shown");
    await key(p, "Escape");
    check(!(await look(p)).settings, "Escape with nothing picked closes Settings", await look(p));
    await done(p, "the keyboard");
  }

  // ── Escape from the chart's buttons closes only what is open here ──
  {
    await serve(rowsOf(400));
    const p = await dev("desk", "escape");
    await open(p);
    const cols = await inView(p);
    await tap(p, cols[10]);
    await press(p, `[aria-label="Previous day"]`);
    await key(p, "Escape");
    let s = await look(p);
    check(s.settings && !s.open && s.range === "1M", "Escape after ‹ lets go of the pick and Settings stays", s);
    await tap(p, (await inView(p))[10]);
    await press(p, ".usage-open");
    await key(p, "Escape");
    s = await look(p);
    check(s.settings && s.unit === "day" && !s.back, "Escape after “Show hours” comes back out and Settings stays", s);
    await tap(p, (await inView(p))[10]);
    await press(p, ".usage-back");
    await key(p, "Escape");
    s = await look(p);
    check(!s.settings, "after ×, with nothing open, Escape closes Settings", s);
    await done(p, "Escape");
  }

  // ── unfolding the phone keeps the picked time ──
  {
    const rows = await serve(rowsOf(400));
    const p = await dev("cover", "unfold");
    await open(p);
    await range(p, "1Y");
    let cols = await inView(p);
    await tap(p, cols[cols.length - 3]);
    const folded = await look(p);
    for (const size of ["fold", "tab", "cover"]) {
      const [w, h, touch, dpr] = SIZES[size];
      await p.viewport(w, h, touch, dpr);
      await settle(p);
      const s = await look(p);
      check(s.when === folded.when && s.requests === folded.requests && !!s.back, `${size === "cover" ? "folded again" : `opened to ${size}`}: the picked ${folded.when} stays picked`, { folded: folded.when, now: s.when, requests: [folded.requests, s.requests] });
      await agrees(p, rows, `${size}: …with its numbers`);
    }
    await done(p, "unfolding");
  }

  // ── a slow line: what is pressed comes before the rest of the history ──
  {
    const rows = await serve(rowsOf(400));
    const p = await dev("desk", "slow line");
    // What the line brings, one answer after the other.
    const asked = new Map(), came = [];
    await p.send("Network.enable");
    p.on("Network.webSocketFrameSent", (e) => { const m = JSON.parse(e.response.payloadData); asked.set(m.id, m); });
    p.on("Network.webSocketFrameReceived", (e) => { const { id } = JSON.parse(e.response.payloadData); if (id) came.push({ of: asked.get(id)?.method, bytes: e.response.payloadData.length }); });
    const usage = (from = 0) => came.slice(from).filter((a) => a.of === "get_usage");
    await mock("/__mock/slow?back=40000");
    await openSettings(p);
    await p.waitFor(`document.querySelector('.usage .kpi')`, 15000);
    check((await look(p)).strip, "a slow line: with the first numbers there is a place for the whole history");
    await key(p, "Escape");
    const at = came.length;
    await p.clickText(".sidebar .srow", "Why is CI slow?");
    await p.waitFor(`document.querySelector('.pane.focused .transcript')?.textContent.includes('it used to be 5')`, 20000);
    const before = usage(at).reduce((n, a) => n + a.bytes, 0);
    check(before < 30_000, "…a chat opened now waits for a month of it at most", { before, all: usage().map((a) => a.bytes) });
    const closed = came.length;
    await sleep(1500);
    check(usage(closed).length === 0, "…and with Usage closed the rest isn't asked for", usage(closed));
    const known = usage().length;
    await open(p);
    await range(p, "All");
    await agrees(p, rows, "…opened again it is all there");
    check(Math.max(...usage().map((a) => a.bytes)) < 30_000 && usage().length > known, "…and never more than a month of it on the line", usage().map((a) => a.bytes));
    await mock("/__mock/slow");
    await done(p, "a slow line");
  }

  // ── a server from before it told the hours of a day ──
  {
    const rows = await serve(rowsOf(100), "&legacy_usage=1");
    const p = await dev("cover", "old server");
    await open(p);
    await range(p, "1D");
    let s = await look(p), cols = await inView(p);
    check(s.unit === "day" && cols.length === 1, "an older server: 1D is one column", { unit: s.unit, columns: cols.length });
    await agrees(p, rows, "…with today's numbers");
    await range(p, "All");
    await agrees(p, rows, "…and All has every day there was");
    await range(p, "1W");
    cols = await inView(p);
    await tap(p, cols[3]);
    s = await look(p);
    check(!s.open && s.back, "…and a picked day has no hours to open", s);
    await tap(p, cols[3]);
    s = await look(p);
    check(s.unit === "day", "…also not by tapping it again", s);
    await done(p, "an older server");
  }

  // ── nothing used, and a single day of use ──
  {
    await serve([]);
    const p = await dev("cover", "nothing");
    await open(p, ".usage .empty-state p");
    check((await p.eval(`document.querySelector('.usage .empty-state p').textContent`)) === "No model requests yet." && !(await p.eval(`!!document.querySelector('.usage-plot')`)), "no use at all: said so, and no empty chart");
    await done(p, "nothing");
  }
  {
    const rows = await serve(rowsOf(60, { skip: (n) => n < 40 }));
    const p = await dev("cover", "quiet month");
    await open(p);
    let s = await look(p);
    check((await p.eval(`document.querySelector('.usage-wait')?.textContent`)) === "Nothing used" && s.requests === "0" && s.value === "0", "a month with no use: the chart says nothing was used", s);
    await range(p, "All");
    await agrees(p, rows, "…and All has what came before");
    await done(p, "a quiet month");
  }
  {
    const rows = await serve(rowsOf(1));
    const p = await dev("cover", "one day");
    await open(p);
    await measure(p, "Requests");
    await range(p, "All");
    const s = await look(p), cols = await inView(p);
    check(s.unit === "day" && cols.length === 7 && !s.strip, "a single day of use: a week of days, no strip", { unit: s.unit, columns: cols.length, strip: s.strip });
    check(await p.eval(`document.querySelector('[aria-label="Earlier"]').disabled && document.querySelector('[aria-label="Later"]').disabled`), "…nothing before or after it");
    await tap(p, cols[6]);
    await agrees(p, rows, "…and today picked shows its numbers");
    await done(p, "one day");
  }

  // ── a day with little use still shows ──
  {
    const rows = [];
    for (let n = 29; n >= 0; n--) if (n !== 10) rows.push(row(ago(n, 12), 0, 100_000_000));
    rows.push(row(ago(10, 12), 0, 800_000), row(ago(10, 12.1), 1, 400_000), row(ago(10, 12.2), 2, 400_000));
    await serve(rows);
    const p = await dev("desk", "little use");
    await open(p);
    const cols = await inView(p);
    const bare = await p.eval(`(() => {
      const svg = document.querySelector('.usage-plot svg'), y = svg.getBoundingClientRect().top + +svg.querySelector('.usage-base').getAttribute('y1') - 0.5;
      return ${JSON.stringify(cols.map((c) => [c.x, c.when]))}.filter(([x]) => !document.elementsFromPoint(x, y).some((e) => e.parentElement?.classList.contains('usage-bars'))).map(([, when]) => when);
    })()`);
    check(cols.length === 30 && !bare.length, "every day with use has a bar, however little next to the others", { columns: cols.length, bare });
    await done(p, "little use");
  }

  // ── the words: never on each other, never cut off, on every screen ──
  const long = () => {
    const rows = rowsOf(400);
    for (let n = 0; n < 400; n += 2) rows.push(row(ago(n, 13), 0, 40_000_000, Date.now(), { provider: "openai-codex", model: "gpt-6.2-astra" }));
    return rows;
  };
  for (const size of Object.keys(SIZES)) {
    await serve(long());
    const p = await dev(size, "words");
    await open(p);
    const bad = [], cut = [], joined = [];
    for (const r of RANGES) {
      await range(p, r);
      const w = await words(p);
      // Read out loud, the date and what a column is stay two words.
      const line = await p.eval(`document.querySelector('.usage-when-text').textContent`);
      if (/by (hour|day|week|month|year)$/.test(line) && !/ by (hour|day|week|month|year)$/.test(line)) joined.push([r, line]);
      if (w.bad.length) bad.push([r, ...w.bad.slice(0, 3)]);
      const cols = await inView(p);
      const widest = cols.reduce((a, c) => (c.when.length > a.when.length ? c : a));
      for (const which of ["Tokens", "Cost"]) {
        await measure(p, which);
        await tap(p, (await inView(p)).find((c) => c.when === widest.when));
        cut.push(...(await cutShort(p)).map((t) => [r, t]));
        await press(p, ".usage-back");
        cut.push(...(await cutShort(p)).map((t) => [r, t]));
      }
      await measure(p, "Tokens");
    }
    check(bad.length === 0, `${size}: in every range the words under and beside the columns are apart and whole`, bad.slice(0, 4));
    check(cut.length === 0, `${size}: the big number and the date are never cut short`, cut.slice(0, 4));
    check(joined.length === 0, `${size}: the date and "by …" don't run into each other`, joined.slice(0, 2));
    await done(p, `${size} words`);
  }
  {
    // A week across New Year, picked, with its button: the longest date there is.
    const back = backTo((t) => t.getMonth() === 0 && t.getDate() === 20), now = Date.now() - back * 86_400_000;
    await serve(rowsOf(200, { now }));
    const p = await dev("cover", "new year", back);
    await open(p);
    await range(p, "3M");
    const cols = await inView(p);
    // (The year stands there once.)
    const week = cols.find((c) => /^[^\d]*Dec \d+ . Jan \d+, \d{4}$/.test(c.when));
    check(week, "a week across New Year names its year once", cols.map((c) => c.when).slice(0, 5));
    await tap(p, week);
    const s = await look(p);
    check(s.open === "Show days" && (await cutShort(p)).length === 0, "a week across New Year on the cover screen: its date is whole beside “Show days”", { when: s.when, cut: await cutShort(p) });
    await done(p, "new year");
  }

  // ── nothing jumps under a moving finger or mouse ──
  for (const size of ["cover", "desk"]) {
    await serve(long());
    const p = await dev(size, "still");
    await open(p);
    await measure(p, "Cost");
    const parts = [".usage-read", ".usage-plot", ".usage-strip", ".usage-chart-bar", ".usage-models", ".usage-prices-bar", ".usage-kpis"];
    const cols = await inView(p), at = await places(p, parts), moved = new Set();
    for (const c of cols) {
      await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: c.x, y: c.y });
      const now = await places(p, parts);
      if (now !== at) moved.add(now);
    }
    await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
    check(moved.size === 0, `${size}: the page holds still as the mouse goes from column to column`, [at, ...moved].slice(0, 2));
    const picked = [];
    for (const i of [2, 3, cols.length - 1]) {
      await tap(p, cols[i]);
      picked.push(await places(p, parts));
    }
    check(picked.every((x) => x === at), `${size}: …and as columns are picked`, [at, ...picked.filter((x) => x !== at)].slice(0, 2));
    await done(p, `${size} holding still`);
  }

  // ── a model has one colour in every view, from the first picture on and after a restart ──
  {
    // Three models of every day, seventeen that were big for a few days long ago, two small ones of late.
    const rows = rowsOf(400);
    const used = (model, from, days, input) => { for (let n = from; n < from + days; n++) rows.push(row(ago(n, 15), 0, input, Date.now(), { model })); };
    used(MODELS[0], 0, 7, 5_000_000);
    for (let m = 1; m <= 17; m++) used(`long-ago-${m}`, 20 + 20 * m, 5, 4_000_000 + 100_000 * m);
    used("small-one", 0, 3, 40_000);
    used("small-two", 1, 12, 30_000);
    // (Each month before the last comes that much later, and there are thirteen.)
    await serve(rows, "&late=400");
    const p = await dev("desk", "colours");
    const seen = new Map(), clash = [], order = {};
    const note = async (where) => {
      const list = await colours(p);
      for (const [name, colour] of list) {
        if (seen.has(name) && seen.get(name) !== colour) clash.push([where, name, seen.get(name), colour]);
        seen.set(name, colour);
      }
      order[where] = list.map(([name]) => name).join();
    };
    await openSettings(p);
    await p.waitFor(`document.querySelector('.usage-models li')`, 15000);
    await note("the first picture");
    await settle(p);
    await note("all of it is here");
    check(!clash.length && order["the first picture"].split(",").length > 3, "the rest of the history comes: every model keeps the colour it has", clash.slice(0, 3));
    for (const r of ["All", "1W", "1M", "3M", "1Y"]) {
      await range(p, r);
      await note(r);
    }
    await tap(p, (await inView(p))[2]);
    await note("a picked week");
    await p.reload();
    await open(p);
    await range(p, "1W");
    await note("after a restart");
    check(order.All.split(",")[0] !== order["1W"].split(",")[0] && seen.size > 12, "the biggest model is another one in the last week than over all", order);
    check(clash.length === 0 && new Set(seen.values()).size === seen.size, "…yet every model keeps its own colour, a small one too, and after a restart", { clash: clash.slice(0, 3), colours: [...seen] });
    await done(p, "colours");
  }
  {
    // Seven others every week: more models than there are colours.
    await serve(Array.from({ length: 35 }, (_, n) => row(ago(n), 0, 100_000 * (1 + (n % 7)), Date.now(), { model: `week-${Math.floor(n / 7)}-${n % 7}` })));
    const p = await dev("desk", "many colours");
    await open(p);
    await range(p, "1W");
    const weeks = [await colours(p)];
    while (weeks.length < 5) {
      await press(p, ".usage-read .icon-btn");
      weeks.push(await colours(p));
    }
    check(new Set(weeks.flat().map(([name]) => name)).size === 35 && weeks.every((w) => new Set(w.map(([, colour]) => colour)).size === 7), "with more models than colours no two in one picture have the same", weeks.map((w) => w.map(([, colour]) => colour)));
    await done(p, "many colours");
  }

  // ── “Numbers per day” (week): the same numbers as a table ──
  for (const [size, r, head] of [["desk", "1M", "Numbers per day"], ["fold", "3M", "Numbers per week"]]) {
    const rows = await serve(rowsOf(400, { skip: (n) => n % 11 === 4 }));
    const p = await dev(size, "table");
    await open(p);
    await range(p, r);
    const cols = await inView(p);
    await press(p, ".usage-days summary");
    const table = await p.eval(`[...document.querySelectorAll('.usage-days tbody tr')].map((tr) => [tr.cells[0].textContent, tr.cells[1].textContent])`);
    const summary = await p.eval(`document.querySelector('.usage-days summary').textContent`);
    const used = cols.filter((c) => rowsNamed(rows, c.when).length).map((c) => c.when).reverse();
    check(summary === head && table.map(([w]) => w).join() === used.join(), `${size} ${r}: “${head}” lists the columns with use, newest first`, { summary, rows: table.length, used: used.length });
    check(table.every(([w, n]) => count(n) === rowsNamed(rows, w).length), `…with each one's rows`, table.filter(([w, n]) => count(n) !== rowsNamed(rows, w).length).slice(0, 3));
    await done(p, `${size} table`);
  }
  finish();
});
