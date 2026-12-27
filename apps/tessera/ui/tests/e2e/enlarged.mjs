// Enlarged means bigger: every visual of a chat has the whole window, its drawing and its text grow, nothing of it is
// cut off (a phone on its side too), its name stands there once, it is the same page with all that was chosen in it,
// and Back leads to where the reader was. Synthetic content only.
import { SHOTS, check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";
import { place } from "../../dev/draw-fixture.mjs";

const PANE = ".pane.focused .transcript";
const fence = (kind, body) => `\`\`\`${kind}\n${JSON.stringify(body)}\n\`\`\``;
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const UP = [22, 18, 25, 0, 14, 30, 28], DOWN = [12, 9, 14, 0, 8, 16, 15];
// As an agent writes one: numbers, a chart of the drawing library and a choice of its own.
const PAGE = `<div class="t-stats"><div>This week<b id="big">220 <small>l</small></b></div><div>Last week<b>264 <small>l</small></b></div><div>Saved<b>17 %</b></div></div>
<div id="c" style="margin:12px 0"></div>
<div class="t-choice"><label><input type="radio" name="x" checked><span>Both beds</span></label><label><input type="radio" name="x"><span>Upper only</span></label></div>
<script src="/board-lib/chart.js"></script><script>
const all = [{ name: 'Upper bed', values: ${JSON.stringify(UP)} }, { name: 'Lower bed', values: ${JSON.stringify(DOWN)} }], both = document.querySelector('input');
const show = () => chart('#c', { type: 'bar', unit: 'l', labels: ${JSON.stringify(DAYS)}, series: both.checked ? all : all.slice(0, 1) });
document.querySelectorAll('input').forEach((i) => i.addEventListener('change', show));
show();
window.born = Math.random();
</script>`;
const PLAIN = `<h2 id="big" style="margin:0 0 8px;font-size:20px">Two beds, one barrel</h2><p style="margin:0 0 8px">The upper bed drinks twice as much as the lower one.</p><svg viewBox="0 0 300 90" style="display:block;width:100%"><rect x="0" y="0" width="190" height="40" fill="#7aa2e3"/><rect x="0" y="50" width="95" height="40" fill="#5fb39e"/></svg>`;
const NATIVE = [
  ["chart", fence("chart", { type: "bar", title: "Water used per bed", unit: "l", labels: DAYS, series: [{ name: "Upper bed", data: UP }, { name: "Lower bed", data: DOWN }] }), "Water used per bed"],
  ["ring", fence("chart", { type: "donut", title: "Where it went", unit: "l", labels: ["Upper bed", "Lower bed", "Pots"], series: [{ data: [137, 74, 9] }] }), "Where it went"],
  ["cards", fence("card", [{ title: "Beds planted", value: "7 of 9", progress: { value: 7, max: 9 } }, { title: "Spent so far", value: "$184", note: "$66 left" }, { title: "Next frost", value: "Fri", tone: "warn", note: "-2 °C expected" }]), ""],
  ["status", fence("status", { title: "Before the frost", items: [{ label: "Cover the lettuce", state: "done", value: "Mon" }, { label: "Drain the hose", state: "active", value: "today" }, { label: "Bring in the lemon tree", state: "warn", detail: "It needs two people." }] }), "Before the frost"],
  ["diagram", fence("diagram", { title: "From roof to bed", nodes: [{ id: "a", label: "Roof" }, { id: "b", label: "Barrel" }, { id: "c", label: "Upper bed" }, { id: "d", label: "Lower bed" }], edges: [{ from: "a", to: "b" }, { from: "b", to: "c" }, { from: "b", to: "d" }] }), "From roof to bed"],
];
const until = async (fn, ms = 6000) => {
  for (const end = Date.now() + ms; ; await sleep(80)) {
    const v = await fn();
    if (v || Date.now() > end) return v;
  }
};
/** The page inside the visual's frame. */
async function inside(p, id) {
  const t = await until(async () => (await p.conn.send("Target.getTargets")).targetInfos.find((t) => t.type === "iframe" && t.url.includes(id)));
  const { sessionId } = await p.conn.send("Target.attachToTarget", { targetId: t.targetId, flatten: true });
  return async (expression) => (await p.conn.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)).result.value;
}
/** How tall the letters of a visual's first words are on the screen, in the chat or enlarged. */
const letters = (p, root) => p.eval(`(() => { const e = document.querySelector('${root}'), t = [...e.querySelectorAll('.answer-value, .answer-status-label, .diagram-label, .answer-categories span, .answer-parts span')].find((x) => [...x.childNodes].some((n) => n.nodeType === 3 && n.data.trim()) && x.getClientRects().length); if (!t) return 0; const r = document.createRange(); r.selectNodeContents([...t.childNodes].find((n) => n.nodeType === 3 && n.data.trim())); return r.getClientRects()[0]?.height ?? 0; })()`);
/** The enlarged view: does it have the window, is any of it cut, how much of the room is drawn on. */
const seen = (p) => p.eval(`(() => {
  const v = document.querySelector('.inline-full'), s = v?.querySelector('.figure-scroll'), d = s?.querySelector('.ivis-room, .answer-visual'); if (!d) return null;
  const r = v.getBoundingClientRect(), at = s.getBoundingClientRect(), b = d.getBoundingClientRect(), pad = getComputedStyle(s), w = s.clientWidth - 2 * parseFloat(pad.paddingLeft), h = s.clientHeight - 2 * parseFloat(pad.paddingTop);
  const over = document.elementFromPoint(6, innerHeight / 2);
  const whole = [r.left, r.top, innerWidth - r.right, innerHeight - r.bottom].every((n) => Math.abs(n) < 1);
  return { window: whole && v.contains(over), box: [r.left, r.top, r.right, r.bottom, innerWidth, innerHeight], bar: Math.round(at.top), over: [s.scrollWidth - s.clientWidth, s.scrollHeight - s.clientHeight],
    wide: b.width / w, tall: b.height / h, off: Math.round((b.top + b.bottom) / 2 - (at.top + at.bottom) / 2), names: v.innerText.split('Water used').length - 1, name: v.querySelector('.figure-source strong')?.textContent ?? '', text: v.innerText };
})()`);
const press = async (p, x, y, touch) => (touch ? p.tap(x, y) : p.mouse(x, y));
const reach = (p, sel) => p.eval(`(async () => { const e = document.querySelector('${sel}'), t = document.querySelector('${PANE}'); t.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true })); e.scrollIntoView({ block: 'center' }); await new Promise((r) => setTimeout(r, 500)); const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);

// (One density for all: the test browser doesn't tell a running page in a frame of another one.)
const SCREENS = [["phone", 412, 915, true], ["phone sideways", 915, 412, true], ["cover", 344, 882, true], ["Fold", 769, 693, true], ["tablet", 1316, 822, true], ["desktop", 1440, 900, false]], DENSITY = 2;

run(async () => {
  await mock("/__mock/reset");
  const p = await device();
  await p.viewport(412, 915, true, DENSITY);
  await signIn(p, "Enlarged");
  const s = await mock("/__mock/draw-chat", { title: "Water", turns: [
    { q: "Show me the water.", steps: [{ show: "page", title: "Water used this week", html: PAGE }, { show: "plain", title: "Beds and barrel", html: PLAIN }], answer: ["Here:", place("page"), "And simpler:", place("plain")].join("\n\n") },
    ...NATIVE.map(([name, body]) => ({ q: `And the ${name}?`, answer: `Here it is.\n\n${body}\n\nThat is all.` })),
  ] });
  for (const [tag, w, h, touch] of SCREENS) {
    await p.viewport(w, h, touch, DENSITY);
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${s.session.id}', { pane: m.workspace.focused() }))`);
    await p.waitFor(`document.querySelectorAll('${PANE} .ivis').length === 2 && document.querySelectorAll('${PANE} .answer-visual').length === ${NATIVE.length}`, 15000);
    await sleep(500);
    const wide = w > 600;
    for (const id of ["page", "plain"]) {
      const card = `${PANE} .ivis[data-board="${s.boards[id]}"]`, at0 = await reach(p, `${card} .figure-open`);
      await p.waitFor(`document.querySelector('${card} .ivis-frame-box.ready')`, 12000);
      await sleep(500);
      const at = await reach(p, `${card} .figure-open`), page = await inside(p, s.boards[id]);
      const chat = () => p.eval(`(() => { const c = document.querySelector('${card}').getBoundingClientRect(); return { top: Math.round(c.top), left: Math.round(c.left), width: Math.round(c.width), height: Math.round(c.height) }; })()`);
      const small = await page(`document.querySelector('#big').getBoundingClientRect().height`), k0 = await p.eval(`document.querySelector('${card} iframe').getBoundingClientRect().width / document.querySelector('${card} iframe').offsetWidth`);
      if (id === "page") await page(`document.querySelectorAll('input')[1].click(); new Promise((r) => setTimeout(r, 300))`);
      const born = await page("window.born"), before = await chat();
      await press(p, at.x, at.y, touch);
      await until(async () => (await p.eval(`!!document.querySelector('.inline-full .ivis-frame-box.ready')`)));
      await sleep(450);
      // (A busy machine gives the page its turn later: what counts is what it comes to.)
      if (id === "page") await until(async () => (await seen(p))?.tall > 0.97, 4000);
      const v = await seen(p), k = await p.eval(`(() => { const f = document.querySelector('.inline-full iframe'); return f.getBoundingClientRect().width / f.offsetWidth; })()`), big = await page(`document.querySelector('#big').getBoundingClientRect().height`);
      const name = `${tag}, ${id === "page" ? "a page with a chart" : "a plain page"}`;
      check(v?.window && v.bar <= 60 && at0, `${name}: enlarged it has the whole window, the app's bars are gone`, v);
      check(v && v?.over?.[0] <= 1 && v?.over?.[1] <= 1, `${name}: …and nothing of it is cut off`, v?.over);
      check(v?.name === (id === "page" ? "Water used this week" : "Beds and barrel") && (id === "plain" || v?.names === 1), `${name}: …its name stands there once`, v && [v?.name, v?.names]);
      if (id === "page") check(v?.tall > 0.97 && v?.wide > 0.97, `${name}: …the drawing takes all the room there is`, v);
      else check(v?.wide > 0.97 || v?.tall > 0.9, `${name}: …it is as big as it can be, in the middle`, v);
      check(tag === "phone sideways" || (big * k) / (small * k0) >= (wide ? 1.15 : 1.0), `${name}: …its text grows with it`, { big, k, small, k0 });
      if (id === "page") {
        const now = await page(`({ born: window.born, on: document.querySelector(':checked').parentElement.textContent, bars: document.querySelectorAll('#c rect').length - 1 })`);
        check(now?.born === born && now.on === "Upper only" && now.bars === 7, `${name}: …it is the page of the chat, with what was chosen in it`, { now, born });
        await p.shot(`${SHOTS}/enlarged-${tag.replace(" ", "-")}.png`);
      }
      await p.eval("history.back()");
      await until(() => p.eval(`!document.querySelector('.inline-full')`));
      await sleep(600);
      const after = await chat(), left = await page(`({ born: window.born, full: document.documentElement.hasAttribute('data-full'), on: document.querySelector(':checked')?.parentElement.textContent })`);
      check(Math.abs(after.top - before.top) <= 1 && after.left === before.left && after.width === before.width, `${name}: Back leads to where the reader was`, { before, after });
      check(left?.born === born && !left.full && (id === "plain" || left.on === "Upper only"), `${name}: …to the same page, laid out for the chat again`, left);
      if (id === "page") await page(`document.querySelectorAll('input')[0].click(); new Promise((r) => setTimeout(r, 300))`);
    }
    for (const [i, [kind, , title]] of NATIVE.entries()) {
      await p.eval(`document.querySelectorAll('${PANE} .answer-visual').forEach((e, i) => { e.id = 'native-' + i; })`);
      const root = `#native-${i}`, at = await reach(p, `${root} .figure-open`), small = await letters(p, root);
      const before = await p.eval(`(() => { const r = document.querySelector('${root}').getBoundingClientRect(); return [Math.round(r.top), Math.round(r.height)]; })()`);
      await press(p, at.x, at.y, touch);
      await until(() => p.eval(`!!document.querySelector('.inline-full .answer-visual')`));
      await sleep(350);
      const v = await seen(p), big = await letters(p, ".inline-full .answer-visual");
      check(v?.window && v?.over?.[0] <= 1 && v?.over?.[1] <= 1 && v?.name?.startsWith(title) && (!title || v?.text?.split(title).length === 2), `${tag}, ${kind}: enlarged it has the whole window, nothing is cut off, its name stands there once`, v);
      const least = kind === "chart" ? (tag === "tablet" || tag === "desktop" ? 1.3 : 1) : tag === "phone sideways" ? 1.15 : w < 600 ? 1.08 : 1.3;
      check(big / small >= least - 0.01, `${tag}, ${kind}: …its text grows with it`, { big, small, least });
      if (kind === "chart") check(v?.tall > 0.97 && v?.wide > 0.97, `${tag}, ${kind}: …the drawing takes all the room there is`, v);
      else check(Math.abs(v?.off) <= 2, `${tag}, ${kind}: …it stands in the middle`, v);
      if (kind === "status" || kind === "cards") await p.shot(`${SHOTS}/enlarged-${kind}-${tag.replace(" ", "-")}.png`);
      if (kind === "diagram") {
        // Its lines are drawn from its boxes: they still end at them.
        const gap = await p.eval(`(() => { const c = document.querySelector('.inline-full .diagram-canvas'), a = c.querySelector('path').getBoundingClientRect(), n = [...c.querySelectorAll('.diagram-node')].map((e) => e.getBoundingClientRect()); return [Math.abs(a.top - n[0].bottom), Math.abs(a.bottom - n[1].top), Math.abs((a.left + a.right) / 2 - (n[0].left + n[0].right) / 2)].map(Math.round); })()`);
        check(gap[0] <= 3 && gap[1] <= 14 && gap[2] <= 3, `${tag}, ${kind}: …its lines lead from box to box`, gap);
      }
      await p.eval("history.back()");
      await until(() => p.eval(`!document.querySelector('.inline-full')`));
      await sleep(250);
      const after = await p.eval(`(() => { const e = document.querySelector('${root}'), r = e.getBoundingClientRect(); return [Math.round(r.top), Math.round(r.height), e.style.zoom, document.activeElement?.className ?? '']; })()`);
      check(Math.abs(after[0] - before[0]) <= 1 && Math.abs(after[1] - before[1]) <= 1 && !after[2], `${tag}, ${kind}: Back leads to where the reader was`, { before, after });
    }
  }
  check(!p.errors.length, "no page errors", p.errors.slice(0, 5));
  finish();
});
