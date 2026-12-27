// A finger that starts on a drawing: what the drawing doesn't use of it moves the chat, up and down, as far and as fast
// as on the words beside it, with the same swing afterwards. A drawing that needs the finger for itself (a canvas, a list
// that scrolls by itself) keeps it. Phone and unfolded phone. Synthetic content only.
import { check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";
import { place } from "../../dev/draw-fixture.mjs";

const PANE = ".pane.focused .transcript";
const WORDS = "Each bed gets its water early in the morning, before the sun is on it. ".repeat(9);
// Every page counts what it gets of a finger, and says so when the finger is gone.
const COUNT = `<script>(() => { let moves = 0; const say = () => parent.postMessage({ counted: moves }, '*'); addEventListener('pointerdown', () => { moves = 0; }, true); addEventListener('pointermove', () => moves++, true); addEventListener('pointercancel', say, true); addEventListener('pointerup', say, true); })()</script>`;
const page = (body, css = "") => `<!doctype html><html><head><style>body{margin:0}${css}</style></head><body>${body}${COUNT}</body></html>`;
const BOX = `<div style="height:220px;background:#456;color:#fff">A picture made of a box</div>`;
const canvas = (style, script = "") => `<canvas id="k" width="300" height="220" style="display:block;width:100%;height:220px;${style}"></canvas><script>const k = document.getElementById('k'), g = k.getContext('2d'); g.fillStyle = '#456'; g.fillRect(0, 0, 300, 220); g.fillStyle = '#9bd'; g.fillRect(40, 40, 200, 120); ${script}</script>`;
const LEAVES = {
  picture: page(`<svg viewBox="0 0 300 200" style="display:block;width:100%"><rect width="300" height="200" fill="#456"/><circle cx="150" cy="100" r="60" fill="#9bd"/></svg>`),
  chart: page(`<div id="c"></div><script src="/board-lib/chart.js"></script><script>chart('#c', { type: 'bar', unit: 'l', labels: ['Mon', 'Tue', 'Wed'], series: [{ name: 'Upper', values: [3, 5, 2] }] })</script>`),
  slider: page(`<label style="display:block;padding:100px 0"><input type="range" value="50" style="width:100%"></label>`),
  "wide table": page(`<div class="table-scroll"><table>${`<tr>${"<td style='white-space:nowrap'>a cell that is wide</td>".repeat(9)}</tr>`.repeat(7)}</table></div>`),
  // As many write it for a page that has the whole screen: nothing goes on beyond its ends.
  "page with ends of its own": page(BOX, "html,body{overscroll-behavior:none}"),
  "page that scrolls its body": page(BOX, "html,body{height:100%}body{overflow:auto;overscroll-behavior:contain}"),
};
const KEEPS = {
  "drawing pad": page(canvas("touch-action:none")),
  "older drawing pad": page(canvas("", "k.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });")),
  "list of its own": page(`<div style="height:220px;overflow-y:auto">${"<p>A line of a list that scrolls by itself</p>".repeat(20)}</div>`),
};
const id = (name) => name.replaceAll(" ", "-");

run(async () => {
  await mock("/__mock/reset");
  for (const [tag, w, h, dpr] of [["phone", 412, 915, 2.625], ["open Fold", 693, 769, 2.6]]) {
    const p = await device();
    await p.viewport(w, h, true, dpr);
    await signIn(p, `Finger ${tag}`);
    await p.eval(`addEventListener('message', (e) => { if (e.data?.counted !== undefined) window.__counted = e.data.counted; })`);
    const all = { ...LEAVES, ...KEEPS };
    const s = await mock("/__mock/draw-chat", { title: "Beds", turns: [
      { q: "Tell me.", answer: Array(6).fill(WORDS).join("\n\n") },
      ...Object.entries(all).map(([name, html]) => ({ q: `Show the ${name}.`, steps: [{ show: id(name), title: `A ${name}`, html }], answer: [WORDS, place(id(name)), WORDS, WORDS].join("\n\n") })),
      { q: "And your own?", answer: [WORDS, `\`\`\`chart\n${JSON.stringify({ type: "bar", title: "Water", labels: ["Mon", "Tue"], series: [{ data: [3, 4] }] })}\n\`\`\``, ...Array(5).fill(WORDS)].join("\n\n") },
    ] });
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${s.session.id}', { pane: m.workspace.focused() }))`);
    await p.waitFor(`document.querySelectorAll('${PANE} .ivis').length === ${Object.keys(all).length}`, 20000);
    const top = () => p.eval(`document.querySelector('${PANE}').scrollTop`);
    /** `sel` in the middle of the chat, drawn. */
    const middle = async (sel) => {
      for (let i = 0; i < 3; i++) {
        await p.eval(`(() => { const t = document.querySelector('${PANE}'), r = document.querySelector('${sel}').getBoundingClientRect(), v = t.getBoundingClientRect(); t.dispatchEvent(new WheelEvent('wheel', { deltaY: -50, bubbles: true })); t.scrollTop += r.top + r.height / 2 - v.top - v.height / 2; })()`);
        await sleep(400);
      }
      if (sel.includes(".ivis")) await p.waitFor(`document.querySelector('${sel}').closest('.ivis').querySelector('.ivis-frame-box.ready')`, 12000);
      return p.eval(`(() => { const r = document.querySelector('${sel}').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
    };
    /** One finger, 220 px in a quarter of a second, its moves as even as a real screen's. What the chat did with it, and once it was gone. */
    const swipe = async (sel, dy) => {
      const { x, y } = await middle(sel), from = await top(), t0 = Date.now(), n = 15;
      const send = (type, i, points) => p.send("Input.dispatchTouchEvent", { type, touchPoints: points, timestamp: (t0 + i * 16) / 1000 });
      await p.eval(`window.__counted = undefined`);
      await send("touchStart", 0, [{ x, y }]);
      for (let i = 1; i <= n; i++) {
        await send("touchMove", i, [{ x, y: y + (dy * i) / n }]);
        await sleep(Math.max(0, t0 + i * 16 - Date.now()));
      }
      const held = Math.round(Math.abs((await top()) - from));
      await send("touchEnd", n + 0.5, []);
      await sleep(1500);
      return { held, end: Math.round(Math.abs((await top()) - from)), counted: await p.eval(`window.__counted ?? null`) };
    };
    await p.eval(`document.querySelectorAll('${PANE} .md-answer > p').forEach((e, i) => { e.id = 'words-' + i; })`);
    const words = await swipe("#words-7", -220), like = (r) => Math.abs(r.held - words.held) <= 30 && Math.abs(r.end - words.end) <= words.end * 0.2;
    check(words.held >= 180 && words.end > words.held + 60, `${tag}: a finger on the words moves the chat and gives it a swing`, words);
    const body = (name) => `${PANE} .ivis[data-board="${s.boards[id(name)]}"] .ivis-body`;
    for (const [name, sel] of [...Object.keys(LEAVES).map((n) => [n, body(n)]), ["chart of the app's own", `${PANE} .answer-visual .answer-plot`]]) {
      const up = await swipe(sel, -220), down = await swipe(sel, 220);
      check(like(up) && like(down), `${tag}, ${name}: the chat goes with the finger as on the words, both ways`, { words, up, down });
    }
    for (const name of Object.keys(KEEPS)) {
      const r = await swipe(body(name), -220);
      check(r.held === 0 && r.end === 0 && (name.startsWith("list") || r.counted >= 10), `${tag}, ${name}: it keeps the finger it needs`, r);
    }
    check(!p.errors.length, `${tag}: no page errors`, p.errors.slice(0, 5));
    await p.close();
  }
  finish();
});
