// The app's own charts and drawings as a picture: "Save as picture" in the enlarged view gives a PNG that looks like what
// was on the screen, sharp, with its name on top, called what the drawing is called. "Share" is there only where the browser
// can hand a file on. Synthetic content only.
import fs from "node:fs";
import path from "node:path";
import { SCRATCH, SHOTS, check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";

const PANE = ".pane.focused .transcript";
const fence = (kind, body) => `\`\`\`${kind}\n${JSON.stringify(body)}\n\`\`\``;
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const OWN = [
  ["chart", "Größe der Beete, m² (l)", fence("chart", { type: "bar", title: "Größe der Beete, m²", unit: "l", labels: DAYS, series: [{ name: "Upper bed", data: [22, 18, 25, 0, 14, 30, 28] }, { name: "Lower bed", data: [12, 9, 14, 0, 8, 16, 15] }] })],
  ["ring", "Where it went (l)", fence("chart", { type: "donut", title: "Where it went", unit: "l", labels: ["Upper bed", "Lower bed", "Pots"], series: [{ data: [137, 74, 9] }] })],
  ["cards", "", fence("card", [{ title: "Beds planted", value: "7 of 9", progress: { value: 7, max: 9 } }, { title: "Spent so far", value: "$184", note: "$66 left" }, { title: "Next frost", value: "Fri", tone: "warn", note: "-2 °C expected" }])],
  ["status", "Before the frost", fence("status", { title: "Before the frost", items: [{ label: "Cover the lettuce", state: "done", value: "Mon" }, { label: "Drain the hose", state: "active", value: "today" }, { label: "Bring in the lemon tree", state: "warn", detail: "It needs two people" }] })],
  ["diagram", "From roof to bed", fence("diagram", { title: "From roof to bed", nodes: [{ id: "a", label: "Roof" }, { id: "b", label: "Barrel" }, { id: "c", label: "Upper bed" }], edges: [{ from: "a", to: "b" }, { from: "b", to: "c" }] })],
  ["calculation", "How long the barrel lasts", fence("calc", { title: "How long the barrel lasts", inputs: [{ type: "range", id: "water", label: "Water in the barrel", min: 0, max: 200, value: 120, unit: "l" }, { type: "choice", id: "day", label: "Used on a day", options: [{ label: "Little", value: 10 }, { label: "Much", value: 20 }], value: 10 }, { type: "number", id: "beds", label: "Beds", min: 1, max: 9, value: 2 }], outputs: [{ label: "It lasts", id: "days", expr: "water / day / beds", digits: 1, unit: "days" }] })],
];
const until = async (fn, ms = 6000) => {
  for (const end = Date.now() + ms; ; await sleep(80)) {
    const v = await fn();
    if (v || Date.now() > end) return v;
  }
};
/** How far two pictures of the same thing are apart, in squares of 1/40 of their width: the mean and the worst of them (0 to 255). */
const apart = (p, saved, seen, crop) => p.eval(`(async () => {
  const load = async (b) => { const i = new Image(); i.src = 'data:image/png;base64,' + b; await i.decode(); return i; };
  const [a, b] = await Promise.all([load('${saved}'), load('${seen}')]), w = 400, h = Math.round(400 * b.height / b.width);
  const px = (i, x, y, iw, ih) => { const c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d', { willReadFrequently: true }); g.imageSmoothingQuality = 'high'; g.drawImage(i, x, y, iw, ih, 0, 0, w, h); return g.getImageData(0, 0, w, h).data; };
  const k = a.width / ${crop.width}, A = px(a, ${crop.x} * k, ${crop.y} * k, ${crop.w} * k, ${crop.h} * k), B = px(b, 0, 0, b.width, b.height), S = 10;
  let sum = 0, n = 0, worst = 0;
  for (let y = 0; y + S <= h; y += S) for (let x = 0; x + S <= w; x += S) { const m = [0, 0, 0, 0, 0, 0]; for (let j = 0; j < S; j++) for (let i = 0; i < S; i++) { const o = ((y + j) * w + x + i) * 4; for (let c = 0; c < 3; c++) { m[c] += A[o + c]; m[c + 3] += B[o + c]; } } const d = Math.max(...[0, 1, 2].map((c) => Math.abs(m[c] - m[c + 3]) / (S * S))); sum += d; n++; worst = Math.max(worst, d); }
  const hues = new Set(); for (let o = 0; o < A.length; o += 4) hues.add((A[o] >> 4) + ',' + (A[o + 1] >> 4) + ',' + (A[o + 2] >> 4));
  return { mean: +(sum / n).toFixed(2), worst: Math.round(worst), hues: hues.size, size: [a.width, a.height] };
})()`);

run(async () => {
  await mock("/__mock/reset");
  const folder = path.join(SCRATCH, "downloads-drawing-picture");
  fs.rmSync(folder, { recursive: true, force: true });
  for (const f of [folder, SHOTS]) fs.mkdirSync(f, { recursive: true });
  const p = await device();
  await p.viewport(412, 915, true, 2);
  await signIn(p, "Picture");
  await p.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: folder });
  const s = await mock("/__mock/draw-chat", { title: "Water", turns: OWN.map(([kind, , body]) => ({ q: `Show the ${kind}.`, answer: `Here it is.\n\n${body}\n\nThat is all.` })) });
  for (const [tag, w, h, touch, theme] of [["phone", 412, 915, true, "dark"], ["phone, light", 412, 915, true, "light"], ["desktop", 1440, 900, false, "dark"]]) {
    await p.viewport(w, h, touch, 2);
    await p.theme(theme);
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${s.session.id}', { pane: m.workspace.focused() }))`);
    await p.waitFor(`document.querySelectorAll('${PANE} .answer-visual .figure-open').length === ${OWN.length}`, 15000);
    for (const [i, [kind, title]] of OWN.entries()) {
      const name = `${tag}, ${kind}`;
      await p.eval(`document.querySelectorAll('${PANE} .answer-visual')[${i}].scrollIntoView({ block: 'center' })`);
      await sleep(250);
      await p.eval(`document.querySelectorAll('${PANE} .answer-visual')[${i}].querySelector('.figure-open').click()`);
      await until(() => p.eval(`!!document.querySelector('.inline-full .answer-visual')`));
      await sleep(400);
      const called = await p.eval(`document.querySelector('.figure-source strong')?.textContent ?? ''`);
      if (called !== title) check(false, `${name}: called what it is called`, called);
      const bar = await p.eval(`[...document.querySelectorAll('.figure-bar > .btn')].map((b) => { const r = b.getBoundingClientRect(); return { label: b.getAttribute('aria-label'), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(innerWidth - r.right) }; })`);
      check(bar?.length === 1 && bar[0].label === "Save as picture" && bar[0].right >= 0 && (!touch || (bar[0].w >= 44 && bar[0].h >= 44)), `${name}: its enlarged view offers it as a picture, and no Share where this browser has none`, bar);
      // Something chosen in it is in the picture, too.
      if (kind === "calculation") await p.eval(`(() => { const f = document.querySelector('.inline-full input[type=range]'); f.value = 60; f.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await sleep(150);
      const at = await p.eval(`(() => { const r = document.querySelector('.figure-scroll > .answer-visual').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);
      // (What opens the closed table is no part of a picture: nothing opens there.)
      const opener = (v) => p.eval(`document.querySelectorAll('.figure-scroll .answer-data:not([open]) .answer-toggle').forEach((e) => { e.style.visibility = '${v}'; })`);
      await opener("hidden");
      const seen = (await p.send("Page.captureScreenshot", { format: "png", clip: { ...at, scale: 1 } })).data;
      await opener("");
      await p.eval(`document.querySelector('[aria-label="Save as picture"]').click()`);
      const file = path.join(folder, `${title.replaceAll("/", " ") || "Chart"}.png`);
      const there = await until(() => fs.existsSync(file) && fs.statSync(file).size > 0, 10000);
      const toast = await until(() => p.eval(`[...document.querySelectorAll('.toast')].map((e) => e.innerText).find((t) => t.includes('Saved in Downloads')) ?? null`));
      check(there && toast?.includes(path.basename(file)), `${name}: it is saved under its own name, and said where`, { toast, files: fs.readdirSync(folder) });
      if (there) {
        const saved = fs.readFileSync(file).toString("base64"), head = title ? 44 : 0;
        const d = await apart(p, saved, seen, { width: Math.ceil(at.width) + 40, x: 20, y: 20 + head, w: at.width, h: at.height });
        check(d.mean < 3 && d.worst < 60 && d.hues > 5, `${name}: the picture is what was on the screen`, d);
        check(d.size[0] >= 2 * at.width && Math.abs(d.size[1] / d.size[0] - (Math.ceil(at.height) + 40 + head) / (Math.ceil(at.width) + 40)) < 0.01, `${name}: …sharp, and nothing around it but its name`, { size: d.size, at });
        fs.copyFileSync(file, `${SHOTS}/picture-${kind}-${tag.replace(", ", "-")}.png`);
        fs.writeFileSync(`${SHOTS}/screen-${kind}-${tag.replace(", ", "-")}.png`, Buffer.from(seen, "base64"));
        fs.rmSync(file);
      }
      await p.eval(`__mod('lib/ui.ts').then((m) => m.toasts().forEach((t) => m.dismissToast(t.id)))`);
      await p.eval("history.back()");
      await until(() => p.eval(`!document.querySelector('.inline-full')`));
      await sleep(300);
    }
  }
  // What has to be scrolled on a phone is in the picture as a whole.
  await p.viewport(412, 915, true, 2);
  const most = Array.from({ length: 24 }, (_, i) => `${i + 1} May`);
  const long = await mock("/__mock/draw-chat", { title: "Much", turns: [
    { q: "Show the pipes.", answer: `Here.\n\n${fence("diagram", { title: "Pipes", nodes: [{ id: "a", label: "Barrel" }, ...["One", "Two", "Three", "Four", "Five", "Six", "Seven"].map((label) => ({ id: label, label }))], edges: ["One", "Two", "Three", "Four", "Five", "Six", "Seven"].map((to) => ({ from: "a", to })) })}\n\nThat is all.` },
    { q: "Show the month.", answer: `Here.\n\n${fence("chart", { type: "bar", title: "May", unit: "l", labels: most, series: [{ name: "Water", data: most.map((_, i) => 5 + (i * 7) % 20) }] })}\n\nThat is all.` },
  ] });
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${long.session.id}', { pane: m.workspace.focused() }))`);
  // (A diagram hides itself, and with it its button, until its lines have their place.)
  await p.waitFor(`document.querySelectorAll('${PANE} .answer-visual .figure-open').length === 2 && !document.querySelector('.answer-visual.fitting')`, 15000);
  for (const [i, name, part] of [[0, "Pipes", ".diagram-scroll"], [1, "May (l)", ".table-wrap"]]) {
    await p.eval(`document.querySelectorAll('${PANE} .answer-visual')[${i}].querySelector('.figure-open').click()`);
    await until(() => p.eval(`!!document.querySelector('.inline-full .answer-visual')`));
    await sleep(400);
    const on = await p.eval(`(() => { const e = document.querySelector('.figure-scroll ${part}'), d = document.querySelector('.figure-scroll > .answer-visual').getBoundingClientRect(); return { w: d.width, h: d.height, wide: e.scrollWidth - e.clientWidth, tall: e.scrollHeight - e.clientHeight }; })()`);
    await p.eval(`document.querySelector('[aria-label="Save as picture"]').click()`);
    const file = path.join(folder, `${name}.png`);
    await until(() => fs.existsSync(file) && fs.statSync(file).size > 0, 10000);
    // The outermost column and row in which there is something: nothing is cut off at the edge, and nothing is missing.
    const got = fs.existsSync(file) && await p.eval(`(async () => { const i = new Image(); i.src = 'data:image/png;base64,${fs.existsSync(file) ? fs.readFileSync(file).toString("base64") : ""}'; await i.decode();
      const c = document.createElement('canvas'); c.width = i.width; c.height = i.height; const g = c.getContext('2d'); g.drawImage(i, 0, 0); const d = g.getImageData(0, 0, i.width, i.height).data; let right = 0, bottom = 0;
      for (let y = 0; y < i.height; y++) for (let x = 0; x < i.width; x++) { const o = (y * i.width + x) * 4; if (Math.abs(d[o] - d[0]) + Math.abs(d[o + 1] - d[1]) + Math.abs(d[o + 2] - d[2]) > 40) { right = Math.max(right, x); bottom = y; } }
      return { w: i.width, h: i.height, right: i.width - right, bottom: i.height - bottom }; })()`);
    const scale = got ? got.w / Math.round(got.w / 2) : 2, whole = got && got.w / scale >= on.w + on.wide + 38 && got.h / scale >= on.h + on.tall + 38;
    check((i ? on.tall : on.wide) > 60 && whole && got.right / scale >= 19 && got.right / scale < 60 && got.bottom / scale >= 19 && got.bottom / scale < 60, `phone, ${name}: all of it is in the picture, also what one has to scroll to`, { on, got });
    if (got) { fs.copyFileSync(file, `${SHOTS}/picture-whole-${i}.png`); fs.rmSync(file); }
    await p.eval("history.back()");
    await until(() => p.eval(`!document.querySelector('.inline-full')`));
    await sleep(300);
  }
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${s.session.id}', { pane: m.workspace.focused() }))`);
  await p.waitFor(`document.querySelectorAll('${PANE} .answer-visual .figure-open').length === ${OWN.length}`, 15000);
  // A browser that hands files on to other apps.
  await p.viewport(412, 915, true, 2);
  await p.eval(`(() => { navigator.canShare = (d) => d.files?.[0]?.type === 'image/png'; navigator.share = async (d) => { window.__shared = { name: d.files[0].name, type: d.files[0].type, size: d.files[0].size, title: d.title }; }; })()`);
  await p.eval(`document.querySelectorAll('${PANE} .answer-visual')[0].querySelector('.figure-open').click()`);
  await until(() => p.eval(`!!document.querySelector('.inline-full .answer-visual')`));
  const both = await p.eval(`[...document.querySelectorAll('.figure-bar > .btn')].map((b) => b.getAttribute('aria-label'))`);
  await p.eval(`document.querySelector('[aria-label="Share"]')?.click()`);
  const shared = await until(() => p.eval(`window.__shared ?? null`), 8000);
  check(both.join() === "Share,Save as picture" && shared?.type === "image/png" && shared.size > 5000 && shared.name === `${OWN[0][1]}.png`, "where the browser can hand a picture on, Share does", { both, shared });
  check(!fs.readdirSync(folder).length, "…without leaving a file behind", fs.readdirSync(folder));
  check(!p.errors.length, "no page errors", p.errors.slice(0, 5));
  finish();
});
