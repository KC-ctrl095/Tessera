// One hand drew it all: on a phone every card in a chat ends on the same line, and so do its buttons and the sign that
// enlarges a drawing; a line at the very edge of a page is there at any width, on any screen; a note is set like a chat
// (size, headings, lists). Synthetic content only.
import { SHOTS, check, device, finish, inFrames, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";
import { landscape, place, sound, trail } from "../../dev/draw-fixture.mjs";

const PANE = ".pane.focused .transcript";
const fence = (kind, body) => `\`\`\`${kind}\n${JSON.stringify(body)}\n\`\`\``;
const ANSWER = ["Here they are:",
  fence("chart", { type: "bar", title: "Water used", unit: "l", labels: ["Mon", "Tue", "Wed"], series: [{ data: [12, 9, 14] }] }),
  "The list:", fence("status", { title: "Before the frost", items: [{ label: "Cover the lettuce", state: "done" }, { label: "Drain the hose", state: "todo" }] }),
  "The parts:", fence("diagram", { title: "Pipes", nodes: [{ id: "a", label: "Roof" }, { id: "b", label: "Barrel" }], edges: [{ from: "a", to: "b" }] }),
  "How long:", fence("calc", { title: "How long it lasts", inputs: [{ type: "range", id: "water", label: "Water", min: 0, max: 200, value: 120, unit: "l" }], outputs: [{ label: "It lasts", id: "days", expr: "water / 20", digits: 0, unit: "days" }] }),
  "By hand:", place("page"), "| Bed | Water |\n|---|---|\n| Upper | 12 |\n| Lower | 9 |"].join("\n\n");

/** Where each card, its last button and each sign that enlarges ends. */
async function edges(probe, tag, w, h, dpr) {
  const p = await device();
  await p.viewport(w, h, true, dpr);
  await signIn(p, `Edges ${tag}`);
  const s = await mock("/__mock/draw-chat", { title: "Garden", turns: [{ q: "Show me all of it.", steps: [
    { share: { name: "beds.png", mime: "image/png", data: landscape(), width: 1280, height: 800 } },
    { share: { name: "trail.webm", mime: "video/webm", data: trail(), width: 180, height: 320, duration_ms: 5000, sound: "none" } },
    { share: { name: "memo.ogg", mime: "audio/ogg", data: sound() } },
    { share: { name: "seeds.csv", mime: "text/csv", data: Buffer.from("Bed,Seeds\nUpper,12\n").toString("base64") } },
    { tool: "note", args: { action: "create", title: "Watering plan", content: "Every two days." }, text: "Saved.", details: { note: { id: probe.note, title: "Watering plan", action: "create", version: 1 } } },
    { show: "page", title: "Two halves", html: "<p>Left and right.</p>" },
  ], answer: ANSWER }] });
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${s.session.id}', { pane: m.workspace.focused() }))`);
  await p.waitFor(`document.querySelector('${PANE} .ivis-frame-box.ready') && document.querySelector('${PANE} .shared-file .btn') && document.querySelector('${PANE} .note-card') && document.querySelectorAll('${PANE} .shared-media').length === 3`, 20000);
  await sleep(600);
  const all = await p.eval(`(() => {
    const t = document.querySelector('${PANE}'), col = t.querySelector('.msg-assistant').getBoundingClientRect(), out = { col: col.right, cards: {}, buttons: {}, signs: {} };
    const seen = (e) => e.getClientRects().length > 0, end = (e) => +(col.right - e.getBoundingClientRect().right).toFixed(2);
    for (const e of t.querySelectorAll('.shared-media > .media-line, .shared-file, .board-card, .answer-visual, .ivis, .table-wrap')) {
      if (e.parentElement.closest('.answer-visual, .shared-file, .board-card')) continue;
      const name = [...e.classList].slice(0, 2).join('.') + (e.querySelector('.media-name, .shared-file-name, .board-card-title')?.textContent ?? '');
      out.cards[name] = end(e);
      const last = [...e.querySelectorAll('.btn, .icon-btn')].filter((b) => seen(b) && !b.closest('.answer-visual, .ivis')).at(-1);
      if (last) out.buttons[name] = end(last);
      const sign = e.querySelector('.figure-open svg');
      if (sign && seen(sign)) out.signs[name] = end(sign);
    }
    return out;
  })()`);
  const near = (o, tol = 1) => Object.values(o).length && Math.max(...Object.values(o)) - Math.min(...Object.values(o)) <= tol;
  check(Object.keys(all.cards).length >= 11 && Object.values(all.cards).every((x) => Math.abs(x) <= 1), `${tag}: every card, picture line and drawing ends where the text does`, all.cards);
  check(Object.keys(all.buttons).length >= 5 && near(all.buttons), `${tag}: …their buttons stand below each other`, all.buttons);
  check(Object.keys(all.signs).length >= 5 && near(all.signs, 1.5), `${tag}: …and so do the signs that enlarge`, all.signs);
  await p.shot(`${SHOTS}/one-hand-${tag}.png`);
  check(!p.errors.length, `${tag}: no page errors`, p.errors.slice(0, 4));
  await p.close();
}

const ROW = `<style>#row{border:1px solid #888;height:60px}</style><div id="row"></div>`;
/** Is the row's line there on all four sides, whatever width the page gets? */
async function lines(tag, w, h, touch, dpr, from) {
  const p = await device();
  await p.viewport(w, h, touch, dpr);
  await signIn(p, `Lines ${tag}`);
  const s = await mock("/__mock/draw-chat", { title: "Lines", turns: [{ q: "Show me.", steps: [{ show: "page", title: "A row", html: ROW }], answer: ["Here:", place("page"), "That is all."].join("\n\n") }] });
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${s.session.id}', { pane: m.workspace.focused() }))`);
  await p.waitFor(`document.querySelector('${PANE} .ivis-frame-box.ready')`, 20000);
  await sleep(500);
  // How far each side stands out from what is around it: 0 where there is no line.
  const sides = async (where) => {
    const f = await p.eval(`(() => { const e = document.querySelector('${where} iframe'), r = e.getBoundingClientRect(); return { x: r.x, y: r.y, k: r.width / e.offsetWidth, w: r.width }; })()`);
    const [i] = await inFrames(p, s.boards.page, `(() => { const r = document.getElementById('row').getBoundingClientRect(); return { l: r.left, t: r.top, w: r.width, h: r.height }; })()`);
    const clip = { x: f.x + i.l * f.k - 6, y: f.y + i.t * f.k - 6, width: i.w * f.k + 12, height: i.h * f.k + 12, scale: 1 };
    const shot = (await p.send("Page.captureScreenshot", { format: "png", clip })).data;
    return p.eval(`(async () => { const m = new Image(); m.src = 'data:image/png;base64,${shot}'; await m.decode(); const c = document.createElement('canvas'); c.width = m.width; c.height = m.height; const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(m, 0, 0);
      const d = g.getImageData(0, 0, c.width, c.height).data, W = c.width, H = c.height, z = Math.ceil(14 * ${dpr}), mx = W >> 1, my = H >> 1, lum = (x, y) => { const o = (y * W + x) * 4; return (d[o] + d[o + 1] + d[o + 2]) / 3; }, base = lum(mx, my), most = (at) => Math.round(Math.max(...Array.from({ length: z }, (_, i) => Math.abs(at(i) - base))));
      return { left: most((i) => lum(i, my)), right: most((i) => lum(W - 1 - i, my)), top: most((i) => lum(mx, i)), bottom: most((i) => lum(mx, H - 1 - i)), w: ${f.w} }; })()`);
  };
  const all = [];
  for (let k = 0; k < 18; k++) {
    await p.eval(`(() => { const e = document.querySelector('${PANE} .ivis'); e.style.width = '${(from + k * 0.31).toFixed(2)}px'; e.style.maxWidth = 'none'; })()`);
    await sleep(130);
    all.push(await sides(`${PANE} .ivis`));
  }
  const least = (list) => Object.fromEntries(["left", "right", "top", "bottom"].map((k) => [k, Math.min(...list.map((x) => x[k]))]));
  check(Object.values(least(all)).every((x) => x > 25), `${tag}: a line at the edge of a page is there on all sides, at 18 widths`, { least: least(all), without: all.filter((x) => Math.min(x.left, x.right, x.top, x.bottom) <= 25) });
  await p.eval(`document.querySelector('${PANE} .ivis').style.cssText = ''`);
  await sleep(200);
  await p.eval(`document.querySelector('${PANE} .ivis .figure-open').click()`);
  await p.waitFor(`document.querySelector('.inline-full .ivis-frame-box.ready')`, 8000);
  await sleep(700);
  const big = await sides(".inline-full");
  check(Object.values(least([big])).every((x) => x > 25), `${tag}: …and enlarged`, big);
  await p.close();
}

const TEXT = "The first line of it, long enough to go on in a second line on a phone of the usual width, as they do.\n\n## A heading\n\n- One\n- Two\n  - Inside\n\n1. First\n2. Second\n\nWith **weight** and `code` in it.";
/** The same text as an answer and as a note. */
async function set(probe, tag, w, h, touch, dpr) {
  const p = await device();
  await p.viewport(w, h, touch, dpr);
  await signIn(p, `Set ${tag}`);
  const s = await mock("/__mock/draw-chat", { title: "Words", turns: [{ q: "Say it.", answer: TEXT }] });
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${s.session.id}', { pane: m.workspace.focused() }))`);
  await p.waitFor(`document.querySelector('${PANE} .msg-assistant li')`, 15000);
  const look = (root, find) => p.eval(`(() => {
    const root = document.querySelector('${root}'), at = (say) => { const w = document.createTreeWalker(root, 4); for (let n; (n = w.nextNode());) { const i = n.data.indexOf(say); if (i >= 0) { const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + 1); return { x: r.getBoundingClientRect().left, y: r.getBoundingClientRect().top, style: getComputedStyle(n.parentElement) }; } } };
    const text = at('The first line'), head = at('A heading'), one = at('One'), inside = at('Inside'), first = at('First'), weight = at('weight'), code = at('code'), px = (s) => +parseFloat(s).toFixed(2);
    const line = ${find}(text);
    return { size: px(text.style.fontSize), line: px(line), head: px(head.style.fontSize), headWeight: head.style.fontWeight, one: px(one.x - text.x), inside: px(inside.x - text.x), first: px(first.x - text.x), weight: weight.style.fontWeight, code: px(code.style.fontSize) };
  })()`);
  const chat = await look(`${PANE} .msg-assistant .md`, "((t) => t.style.lineHeight)");
  await p.eval(`__mod('lib/notes.ts').then(m => m.openNote('${probe.words}', { pane: undefined }))`);
  await p.waitFor(`document.querySelector('.pane.focused .note-ed .cm-line.cm-li')`, 15000);
  await sleep(400);
  const note = await look(".pane.focused .note-ed .cm-content", "((t) => t.style.lineHeight)");
  const off = Object.fromEntries(Object.keys(chat).filter((k) => !/eight/.test(k)).map((k) => [k, +(note[k] - chat[k]).toFixed(2)]));
  check(Object.values(off).every((x) => Math.abs(x) <= 1) && Math.abs(off.size) < 0.1, `${tag}: a note has a chat's size, headings and indents`, { chat, note });
  check(chat.headWeight === note.headWeight && chat.weight === note.weight, `${tag}: …and its weights`, { chat: [chat.headWeight, chat.weight], note: [note.headWeight, note.weight] });
  const round = await p.eval(`(() => { const b = getComputedStyle(document.querySelector('.pane.focused .cm-mark-bullet'), '::before'); return { radius: b.borderRadius, w: b.width, h: b.height }; })()`);
  check(round.radius === "50%" && round.w === round.h, `${tag}: …with the same round points`, round);
  await p.shot(`${SHOTS}/one-hand-note-${tag}.png`);
  await p.close();
}

run(async () => {
  await mock("/__mock/reset");
  const probe = await wsClient("One hand");
  probe.note = (await probe.rpc("save_note", { title: "Watering plan", content: "Every two days." })).result.id;
  probe.words = (await probe.rpc("save_note", { title: "Words", content: TEXT })).result.id;
  await edges(probe, "phone", 412, 915, 2.625);
  await edges(probe, "cover", 344, 882, 2.625);
  await lines("Windows at 125 %", 1537, 864, false, 1.25, 500);
  await lines("150 %", 1233, 801, false, 1.5, 500);
  await lines("tablet", 1316, 822, true, 2.25, 484);
  await lines("open Fold", 693, 769, true, 2.6, 500);
  await set(probe, "desktop", 1440, 900, false, 1);
  await set(probe, "phone", 412, 915, true, 2.625);
  probe.close();
  finish();
});
