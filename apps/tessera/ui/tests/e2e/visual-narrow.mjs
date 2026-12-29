// A chart a little wider than its column (on an unfolded phone with two
// tiles): rows with a fixed label column, a bar track and a fixed value column. Inline it
// was hidden behind "doesn't fit here", and its full view said "didn't draw a readable
// visual". Now it is laid out wider than its column, with room for the bars, and drawn
// smaller, so all of it shows. Enlarged it is the same page on the whole window, also from half an
// unfolded phone, and its bars keep their room. Synthetic content only.
import { SHOTS, check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";

const page = `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;font:14px/1.4 system-ui,sans-serif;padding:20px 24px}
h2{font-size:15px;font-weight:600;margin:0 0 4px}
.row{display:grid;grid-template-columns:230px 1fr 92px;align-items:center;gap:12px;margin:7px 0}
.lab{font-size:13px}.lab small{display:block;font-size:11px;opacity:.7}
.track{position:relative;height:16px;border:1px solid #555}
.bar{position:absolute;top:0;bottom:0;left:0;background:#888}
.val{font-size:13px;text-align:right}
</style></head><body>
<h2>Speed of three example models</h2>
<div class="row"><div class="lab">Model A <small>measured</small></div><div class="track"><div class="bar" style="width:76%"></div></div><div class="val">228–281</div></div>
<div class="row"><div class="lab">Model B <small>measured</small></div><div class="track"><div class="bar" style="width:43%"></div></div><div class="val">128–170</div></div>
<div class="row"><div class="lab">Model C <small>estimate</small></div><div class="track"><div class="bar" style="width:50%"></div></div><div class="val">150–250</div></div>
</body></html>`;
const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => { ${js} })`);
const answer = ["Here is the chart.", "```visual\n{board}\n```", "Below the chart."].join("\n\n");

// Evaluate inside the visual's own page (its frame), found by the board id in its address.
async function inside(p, board, expr) {
  for (let i = 0; i < 40; i++) {
    const t = (await p.conn.send("Target.getTargets")).targetInfos.filter((x) => x.type === "iframe" && x.url.includes(board));
    if (t.length) {
      const out = [];
      for (const target of t) {
        const { sessionId } = await p.conn.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
        out.push((await p.conn.send("Runtime.evaluate", { expression: expr, returnByValue: true }, sessionId)).result.value);
        await p.conn.send("Target.detachFromTarget", { sessionId }).catch(() => {});
      }
      return out;
    }
    await sleep(100);
  }
  return [];
}
const bars = `[...document.querySelectorAll('.track')].map(t => Math.round(t.getBoundingClientRect().width))`;

run(async () => {
  for (const [label, w, h, two, theme] of [["fold-two-tiles", 703, 780, true, "dark"], ["phone", 412, 915, false, "light"]]) {
    await mock("/__mock/reset");
    const p = await device();
    await p.viewport(w, h, true, 2.625);
    await signIn(p, `Narrow ${label}`);
    await p.theme(theme);
    const s = await mock("/__mock/visual-chat", { study: true, title: "Speed", html: page, answer });
    if (two) {
      const other = await mock("/__mock/visual-chat", { study: true, title: "Other", html: "<p>Left</p>", answer: "The left chat." });
      await ws(p, `m.openSession('${other.session.id}', { pane: m.workspace.focused() })`);
      await sleep(400);
      await ws(p, `m.openSession('${s.session.id}', { beside: true })`);
    } else await ws(p, `m.openSession('${s.session.id}', { pane: m.workspace.focused() })`);
    const f = `.md-answer .ivis[data-board="${s.boards[0]}"]`;
    await p.waitFor(`document.querySelector('${f} .ivis-frame-box.ready')`, 15000);
    await sleep(800);
    const inline = await p.eval(`(() => {
      const v = document.querySelector('${f}'), body = v.querySelector('.ivis-body'), frame = v.querySelector('iframe'), r = frame.getBoundingClientRect(), b = body.getBoundingClientRect();
      return { col: body.clientWidth, scroll: body.scrollWidth, inert: body.inert, laid: frame.clientWidth, left: r.left - b.left, right: b.right - r.right, scale: r.width / frame.clientWidth,
        shown: frame.checkVisibility({ opacityProperty: true }), mask: getComputedStyle(body).maskImage, words: v.innerText.trim() };
    })()`);
    check(inline.shown && !inline.inert && inline.laid > inline.col && Math.abs(inline.left) <= 1 && Math.abs(inline.right) <= 1 && inline.scroll <= inline.col + 1 && inline.scale >= 0.62,
      `${label}: inline, all of the chart is shown, drawn a little smaller and still readable`, inline);
    check(inline.mask === 'none' && inline.words === 'Speed', `${label}: …with no fade, no scrolling and no words`, inline);
    const cut = (await inside(p, s.boards[0], `[...document.querySelectorAll('.lab, .track, .val')].filter(e => { const r = document.createRange(); r.selectNodeContents(e); const x = r.getBoundingClientRect(), b = e.getBoundingClientRect(); return b.left < 0 || b.right > innerWidth || x.right > innerWidth; }).length`))[0];
    check(cut === 0, `${label}: every column, the numbers too, is inside what is seen`, cut);
    const tracks = (await inside(p, s.boards[0], bars))[0] ?? [];
    check(tracks.length === 3 && tracks.every((t) => t >= 40), `${label}: inline, the bars have room (their tracks aren't squeezed to nothing)`, tracks);
    await p.shot(`${SHOTS}/visual-narrow-inline-${label}.png`);

    // Enlarged: the page of the chat with the whole window, nothing over it, bigger, its bars too.
    await inside(p, s.boards[0], "window.ours = 7");
    await p.eval(`document.querySelector('${f} .figure-open button, ${f} .figure-open')?.click()`);
    await p.waitFor(`document.querySelector('.figure-scroll .ivis-frame-box.ready')`, 8000);
    await sleep(800);
    const full = await p.eval(`(() => {
      const r = document.querySelector('.figure-scroll'), b = r.querySelector('.ivis-frame-box'), fr = r.querySelector('iframe'), note = r.querySelector('.ivis-line'), at = fr.getBoundingClientRect(), v = r.getBoundingClientRect();
      return { shown: fr.checkVisibility({ opacityProperty: true }), note: note?.checkVisibility() ? note.textContent : '', window: r.closest('.inline-full').clientWidth === innerWidth,
        box: Math.round(b.getBoundingClientRect().width), view: r.clientWidth, scroll: r.scrollWidth, left: at.left - v.left, right: v.right - at.right, laid: fr.clientWidth, scale: at.width / fr.clientWidth };
    })()`);
    const ours = await inside(p, s.boards[0], "window.ours");
    check(full.shown && !full.note && ours.length === 1 && ours[0] === 7, `${label}: enlarged, the page of the chat is shown at once, not loaded again, with no note over it`, { ...full, ours });
    check(full.window && full.box <= full.view && full.scroll <= full.view && full.left >= 0 && full.right >= 0 && full.scale > inline.scale,
      `${label}: …on the whole window, all of it without scrolling sideways and bigger than in the chat`, { ...full, inline: inline.scale });
    const wide = (await inside(p, s.boards[0], bars))[0] ?? [];
    check(wide.length === 3 && wide.every((t, i) => t >= 40 && t * full.scale >= tracks[i] * inline.scale), `${label}: enlarged, the bars have room too, no less than in the chat`, { wide, tracks });
    await p.shot(`${SHOTS}/visual-narrow-full-${label}.png`);
    console.log("errors", p.errors);
    check(!p.errors.length, `${label}: no page errors`, p.errors);
    await p.close();
  }

  // A full view whose page never says its size is shown once its time is up, not covered.
  await mock("/__mock/reset");
  const p = await device();
  await p.viewport(412, 915, true, 2.625);
  await signIn(p, "Narrow quiet");
  await p.theme("dark");
  // It takes the size reporter's place, so nothing is ever said.
  const quiet = '<script>addEventListener("load", (e) => e.stopImmediatePropagation(), true); window.setTimeout = () => 0; window.ResizeObserver = class { observe() {} };</script><p>This page never says how tall it is.</p>';
  const s = await mock("/__mock/visual-chat", { study: true, title: "Quiet", html: quiet, answer });
  await ws(p, `m.openSession('${s.session.id}', { pane: m.workspace.focused() })`);
  const f = `.md-answer .ivis[data-board="${s.boards[0]}"]`;
  await p.waitFor(`document.querySelector('${f} .figure-open')`, 15000);
  await p.eval(`document.querySelector('${f} .figure-open button, ${f} .figure-open')?.click()`);
  await sleep(6500);
  const q = await p.eval(`(() => {
    const r = document.querySelector('.figure-scroll'), fr = r?.querySelector('iframe'), note = r?.querySelector('.ivis-line');
    return { ready: !!r?.querySelector('.ivis-frame-box.ready'), shown: !!fr?.checkVisibility({ opacityProperty: true }), note: note?.checkVisibility() ? note.textContent : '' };
  })()`);
  check(q.ready && q.shown && !q.note, "a full view whose page never says its size is shown after its time is up, not covered by a note", q);
  check(!p.errors.length, "no page errors (quiet page)", p.errors);
  await p.close();
  finish();
});
