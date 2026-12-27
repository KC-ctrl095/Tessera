// Two chats side by side on an opened foldable, and one of them over the whole screen (tablets too): the space around
// the pair is the same everywhere, the grip stands in the middle of its gap on every page and in every frame of a
// swipe, turning pages changes no tile's width, and a tile takes the screen and gives it back by its button, the
// grip, two fingers, the keyboard and the system's back, without losing the place that was being read.
import { SHOTS, check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";

const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => { ${js} })`);
const touch = (p, type, pts) => p.send("Input.dispatchTouchEvent", { type, touchPoints: pts.map(([x, y], id) => ({ x, y, id })) });
const drag = async (p, x0, y0, x1, y1, { steps = 14, hold = 0, end = true } = {}) => {
  await touch(p, "touchStart", [[x0, y0]]);
  await sleep(30);
  for (let k = 1; k <= steps; k++) {
    await touch(p, "touchMove", [[x0 + ((x1 - x0) * k) / steps, y0 + ((y1 - y0) * k) / steps]]);
    await sleep(16);
  }
  await sleep(hold);
  if (end) await touch(p, "touchEnd", []);
};
/** Two fingers on one tile, from one distance to another. */
const fingers = async (p, cx, cy, from, to) => {
  const at = (d) => [[cx - d / 2, cy], [cx + d / 2, cy]];
  await touch(p, "touchStart", [at(from)[0]]);
  await touch(p, "touchStart", at(from));
  for (let k = 1; k <= 12; k++) {
    await touch(p, "touchMove", at(from + ((to - from) * k) / 12));
    await sleep(16);
  }
  await touch(p, "touchEnd", []);
};

/** Tiles in view and grips, in pixels of the workspace. A grip counts by how strongly it shows. */
const LOOK = `(() => {
  const area = document.querySelector('.workspace'), a = area.getBoundingClientRect();
  const panes = [...area.querySelectorAll('.pane')].filter(e => { const c = getComputedStyle(e); return c.display !== 'none' && c.visibility !== 'hidden'; }).map(e => {
    const r = e.getBoundingClientRect(), cut = getComputedStyle(e).clipPath.match(/inset\\(([^)]*)\\)/)?.[1].split(' ').map(parseFloat) ?? [0]; const right = r.right - a.left - (cut[1] ?? cut[0]);
    return { id: e.dataset.paneId, l: r.left - a.left, r: right, w: r.width, t: r.top - a.top, b: a.bottom - r.bottom, moves: e.getAnimations().length > 0 }; }).sort((x, y) => x.l - y.l);
  const grips = [...area.querySelectorAll('.dual-grip')].map(e => { const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2 - a.left, y: r.top + r.height / 2 - a.top, o: +getComputedStyle(e.parentElement).opacity }; });
  return { W: a.width, H: a.height, panes, grips };
})()`;
const look = (p) => p.eval(LOOK);
const watch = (p) => p.eval(`(() => { window.__frames = []; const go = () => { const f = ${LOOK}; f.at = performance.now(); window.__frames.push(f); window.__watch = requestAnimationFrame(go); }; go(); })()`);
const watched = (p) => p.eval(`(() => { cancelAnimationFrame(window.__watch); return window.__frames; })()`);
const inView = (f) => f.panes.filter((q) => q.r > 1 && q.l < f.W - 1);
/** The middle of every gap between two neighbours. */
const gaps = (f) => f.panes.slice(1).map((q, i) => ({ x: (f.panes[i].r + q.l) / 2, w: q.l - f.panes[i].r }));
/** How far each grip that shows is from the nearest gap. */
const strays = (f) => f.grips.filter((g) => g.o > 0.05 && g.x > -4 && g.x < f.W + 4).map((g) => Math.min(...gaps(f).map((q) => Math.abs(q.x - g.x))));
const round = (v) => Math.round(v * 100) / 100;
/** The frame with the grip furthest from its gap, for the report. */
const worst = (frames) => frames.map((f, i) => ({ i, off: round(Math.max(0, ...strays(f))), grips: f.grips.filter((g) => g.o > 0.05).map((g) => round(g.x)), panes: f.panes.map((q) => [round(q.l), round(q.r)]) })).sort((a, b) => b.off - a.off)[0];

const CHATS = ["ses_e0b6d4a29c1f", "ses_wb7c1e5a9f20", "ses_1d9e4b7a0c52", "ses_5a3e8f10c2d9", "ses_8c1f2a9d4e70"];
const setup = async (p, chats = CHATS) => {
  await ws(p, `m.openSession('${chats[0]}', { pane: m.workspace.focused() })`);
  for (const id of chats.slice(1)) {
    await sleep(150);
    await ws(p, `m.openSession('${id}', { beside: true })`);
  }
  await sleep(500);
  await ws(p, `m.focusPane(m.workspace.order()[0])`);
  await sleep(900);
};
const order = (p) => ws(p, `return m.workspace.order()`);
const full = (p) => ws(p, `return m.workspace.maximized()`);
const button = (id) => `[data-pane-id="${id}"] .head-max`;

run(async () => {
  for (const [name, w, h, dpr] of [["fold", 693, 769, 2], ["fold-side", 769, 693, 2]]) {
    console.log(`— ${name} (${w}×${h})`);
    await mock("/__mock/reset");
    await mock("/__mock/mosaics/reset");
    const p = await device();
    await p.viewport(w, h, true, dpr, { screen: false });
    await signIn(p, `Pair ${name}`);
    const drawn = (await mock("/__mock/visual-chat", { count: 4 })).session.id;
    // (The drawing isn't in the second chat: that one is swiped, and a drawing keeps the touch that starts on it.)
    const chats = [CHATS[0], CHATS[2], CHATS[3], drawn, CHATS[4]];
    await setup(p, chats);
    const ids = await order(p);
    check((await ws(p, `return m.workspace.mode()`)) === "dual" && ids.length === CHATS.length, `${name}: ${CHATS.length} chats, two on screen`, ids);
    const opened = await ws(p, `return m.workspace.order().map((id) => m.workspace.panes[id].content.sessionId)`);
    check(JSON.stringify(opened) === JSON.stringify(chats), `${name}: each new one is the next after the one it was opened from`, opened);

    // ── the same space everywhere, on every page ──
    const pages = [];
    for (let s = 0; s + 1 < ids.length; s++) {
      if (s) {
        await ws(p, `m.focusPane('${ids[s + 1]}')`);
        await sleep(700);
      }
      const f = await look(p), [a, b] = inView(f), grip = f.grips.filter((g) => g.o > 0.5);
      pages.push({ left: round(a.l), between: round(b.l - a.r), right: round(f.W - b.r), top: round(a.t), bottom: round(a.b), grips: grip.length, off: round((grip[0]?.x ?? 0) - (a.r + b.l) / 2), up: round((grip[0]?.y ?? 0) - f.H / 2) });
    }
    const G = pages[0].top;
    check(pages.every((q) => [q.left, q.between, q.right, q.top, q.bottom].every((v) => Math.abs(v - G) < 0.6)), `${name}: left, between, right, above and below: the same space on all ${pages.length} pages`, pages);
    check(pages.every((q) => q.grips === 1 && Math.abs(q.off) < 0.6 && Math.abs(q.up) < 1), `${name}: one grip, in the middle of the gap and of the screen's height`, pages.map((q) => [q.grips, q.off, q.up]));
    await p.shot(`${SHOTS}/${name}-pair.png`);

    // ── frame by frame through a swipe ──
    await ws(p, `m.focusPane('${ids[1]}'); m.setDualRatio(0.62)`);
    await sleep(700);
    const wide = Object.fromEntries((await look(p)).panes.map((q) => [q.id, round(q.w)]));
    await watch(p);
    await drag(p, w * 0.8, h * 0.5, w * 0.3, h * 0.5 + 4);
    await sleep(900);
    const frames = await watched(p);
    const off = frames.map((f) => Math.max(0, ...strays(f)));
    check(frames.length > 12 && Math.max(...off) < 1, `${name}: in all ${frames.length} frames of a swipe every grip stands in its gap`, { worst: round(Math.max(...off)), at: off.findIndex((v) => v >= 1) });
    const mine = frames.map((f) => { const g = gaps(f).find((q) => q.x > 40 && q.x < f.W - 40 && f.panes.some((t) => t.id === ids[2] && Math.abs(t.l - (q.x + q.w / 2)) < 1)); return g ? (f.grips.some((k) => k.o > 0.5 && Math.abs(k.x - g.x) < 1) ? 1 : 0) : null; }).filter((v) => v !== null);
    check(mine.length > 4 && mine.every(Boolean), `${name}: the grip never leaves its two chats on the way`, mine.join(""));
    const moved = frames.map((f) => f.panes.map((q) => [q.id, round(q.w)])).flat().filter(([id, v]) => Math.abs(v - wide[id]) > 0.6);
    check(!moved.length, `${name}: no chat changes its width while pages turn`, moved.slice(0, 4));
    const last = await look(p);
    check(inView(last).length === 2 && last.grips.filter((g) => g.o > 0.5).length === 1, `${name}: at rest one grip shows again`, last.grips.map((g) => [round(g.x), g.o]));
    await ws(p, `m.setDualRatio(0.5)`);

    // ── one of them over the whole screen, and back ──
    for (const side of [0, 1]) {
      await ws(p, `m.focusPane('${ids[2]}'); m.focusPane('${ids[1]}')`);
      await sleep(700);
      const before = await look(p), pair = inView(before).map((q) => q.id), id = pair[side];
      const where = side ? "right" : "left";
      const has = await p.eval(`(() => { const b = document.querySelector('${button(id)}'); if (!b) return null; const r = b.getBoundingClientRect(), x = b.parentElement.querySelector('.head-close').getBoundingClientRect(); return { label: b.getAttribute('aria-label'), w: r.width, h: r.height, before: r.right <= x.left + 1, x: r.left + r.width / 2, y: r.top + r.height / 2, hit: document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('button') === b }; })()`);
      if (!check(has && has.label === "Full screen" && has.w >= 40 && has.h >= 40 && has.before && has.hit, `${name}: the ${where} chat's header has “Full screen” before its close, a whole finger big`, has)) continue;
      await watch(p);
      await p.tap(has.x, has.y);
      await sleep(900);
      const grow = await watched(p);
      const f = await look(p), [one, two] = inView(f);
      check(one?.id === id && !two && Math.abs(one.l - G) < 0.6 && Math.abs(f.W - one.r - G) < 0.6 && Math.abs(one.t - G) < 0.6, `${name}: it fills the screen, the other one is out of sight`, inView(f));
      check(!f.grips.some((g) => g.o > 0.05), `${name}: …and no grip is left standing`, f.grips);
      const box = await p.eval(`getComputedStyle(document.querySelector('${button(id)}')).backgroundColor`);
      check(/, 0\)$|transparent/.test(box), `${name}: …the tapped button keeps no grey box`, box);
      check(grow.length > 5 && grow.every((q) => inView(q).some((t) => t.id === id)), `${name}: …it was there in every frame on the way (${grow.length})`);
      const beside = pair[1 - side], other = (frames) => [...new Set(frames.flatMap((q) => inView(q).map((t) => t.id)))].filter((t) => t !== id && t !== beside);
      check(!other(grow).length, `${name}: …and no other chat shows up on the way`, other(grow));
      check(Math.max(...grow.map((q) => Math.max(0, ...strays(q)))) < 1.5, `${name}: …the grip goes with its gap`, worst(grow));
      await p.shot(`${SHOTS}/${name}-full-${where}.png`);
      const back = await p.eval(`document.querySelector('${button(id)}')?.getAttribute('aria-label')`);
      check(back === "Exit full screen", `${name}: the same button leads back`, back);
      await watch(p);
      await p.click(button(id));
      await sleep(900);
      const shrink = await watched(p);
      check(shrink.length > 5 && !other(shrink).length, `${name}: on the way back only the two are seen`, other(shrink));
      check(Math.max(...shrink.map((q) => Math.max(0, ...strays(q)))) < 1.5, `${name}: …with the grip between them all the way`, worst(shrink));
      const again = await look(p);
      check(JSON.stringify(inView(again).map((q) => [q.id, round(q.l), round(q.w)])) === JSON.stringify(inView(before).map((q) => [q.id, round(q.l), round(q.w)])), `${name}: …to the same two chats, each where it was`, { before: inView(before).map((q) => q.id), again: inView(again).map((q) => q.id) });
    }

    // ── what is being read stays where it is, only bigger (the text above it may lose a line or two) ──
    const chat = await ws(p, `return m.paneShowing('${drawn}')`);
    await ws(p, `m.focusPane('${chat}')`);
    const FRAME = `[...document.querySelectorAll('[data-pane-id="${chat}"] .ivis')][1]`;
    await p.waitFor(`${FRAME}?.getBoundingClientRect().height > 80`, 12000).catch(() => {});
    const VIS = `(() => { const v = ${FRAME}; if (!v) return null; const t = v.closest('.transcript').getBoundingClientRect(), r = v.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), top: Math.round(r.top - t.top) }; })()`;
    for (let k = 0; k < 3; k++) { // (drawings above it may still find their height)
      await p.eval(`(() => { const v = ${FRAME}, t = v?.closest('.transcript'); if (!t) return; t.dispatchEvent(new WheelEvent('wheel', { deltaY: -1, bubbles: true })); t.scrollTop += v.getBoundingClientRect().top - t.getBoundingClientRect().top - 90; })()`);
      await sleep(700);
    }
    await p.shot(`${SHOTS}/${name}-pair-visual.png`);
    const small = await p.eval(VIS);
    await p.click(button(chat));
    await sleep(1600);
    const big = await p.eval(VIS);
    check(small && big && big.w > small.w * 1.6 && Math.abs(big.top - small.top) < 50, `${name}: a drawing in the chat is much bigger and still where it was`, { small, big });
    await p.shot(`${SHOTS}/${name}-full-visual.png`);
    await p.click(button(chat));
    await sleep(1200);
    const re = await p.eval(VIS);
    check(re && Math.abs(re.w - small.w) < 2 && Math.abs(re.top - small.top) < 50, `${name}: …and back again`, { small, re });
    await ws(p, `m.focusPane('${ids[1]}')`);
    await sleep(500);
    await p.click(button(ids[1]));
    await sleep(700);

    // ── the next chat comes the same way, and the system's back returns to two ──
    await drag(p, w * 0.75, h * 0.8, w * 0.25, h * 0.8 + 3);
    await sleep(800);
    let f = await look(p);
    check(inView(f).length === 1 && inView(f)[0].id === ids[2] && (await full(p)) === ids[2], `${name}: a swipe brings the next chat over the whole screen too`, inView(f));
    const dots = await p.eval(`(() => { const d = [...document.querySelectorAll('.topbar > .ws-dots button')]; return d.length ? d.map(e => e.classList.contains('on') ? 1 : 0).join('') : null; })()`);
    check(dots === "00100", `${name}: the page marks show one of ${ids.length}`, dots);
    await p.eval(`history.back()`);
    await sleep(900);
    f = await look(p);
    check(inView(f).length === 2 && !(await full(p)) && inView(f).some((q) => q.id === ids[2]), `${name}: the system's back brings the two back, this chat among them`, inView(f).map((q) => q.id));

    // ── two fingers, and the grip taken to the side ──
    const [L, R] = inView(f);
    await fingers(p, (L.l + L.r) / 2, h * 0.5, 70, 190);
    await sleep(900);
    check((await full(p)) === L.id, `${name}: two fingers spread on a chat give it the screen`, await full(p));
    const zoom = await p.eval(`visualViewport.scale`);
    check(zoom === 1, `${name}: …and the page itself is not zoomed`, zoom);
    await fingers(p, w / 2, h * 0.5, 260, 90);
    await sleep(900);
    f = await look(p);
    check(!(await full(p)) && inView(f).length === 2 && !(await p.eval(`!!document.querySelector('.overview')`)), `${name}: pinched, the two are back (not yet all tiles)`, inView(f).map((q) => q.id));
    const ratio = await ws(p, `return m.workspace.dualRatio()`);
    const grip = f.grips.find((g) => g.o > 0.5);
    const top = await p.eval(`document.querySelector('.workspace').getBoundingClientRect().top`);
    await drag(p, grip.x, grip.y + top, 60, grip.y + top, { steps: 20, hold: 250, end: false });
    const going = await p.eval(`document.querySelector('.pane.leaving')?.dataset.paneId ?? null`);
    await p.shot(`${SHOTS}/${name}-grip-to-side.png`);
    await touch(p, "touchEnd", []);
    await sleep(900);
    check(going === L.id && (await full(p)) === R.id, `${name}: the grip taken to the side: that chat fades, and the other one gets the screen`, { going, full: await full(p) });

    // ── as it was left ──
    await p.reload(2500);
    await sleep(900);
    f = await look(p);
    check((await full(p)) === R.id && inView(f).length === 1 && inView(f)[0].id === R.id, `${name}: after a restart it still has the screen`, inView(f).map((q) => q.id));
    await p.click(button(R.id));
    await sleep(900);
    check((await ws(p, `return m.workspace.dualRatio()`)) === ratio && inView(await look(p)).length === 2, `${name}: …and gives it back, the two as wide as before`);
    // One at a time stays one at a time when a chat goes or a new one comes.
    await p.click(button(R.id));
    await sleep(700);
    await ws(p, `m.closePane('${R.id}')`);
    await sleep(700);
    f = await look(p);
    check(inView(f).length === 1 && (await full(p)) === inView(f)[0].id, `${name}: closing it shows the next one the same way`, inView(f).map((q) => q.id));
    await ws(p, `m.newChat({ beside: true })`);
    await sleep(900);
    f = await look(p);
    check(inView(f).length === 1 && (await full(p)) === (await ws(p, `return m.workspace.focused()`)), `${name}: a new chat comes up the same way`, inView(f).map((q) => q.id));
    check(!p.errors.length, `${name}: no page errors`, p.errors);
    await p.close();
  }

  // ── a tablet: tiles in a mosaic ──
  console.log("— tablet (1316×822)");
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const tab = await device();
  await tab.viewport(1316, 822, true, 1.5, { screen: false });
  await signIn(tab, "Pair tablet");
  await setup(tab, CHATS.slice(0, 3));
  const t = await order(tab);
  check((await ws(tab, `return m.workspace.mode()`)) === "tile", "tablet: tiles");
  const all = await tab.eval(`[...document.querySelectorAll('.pane .head-max')].map(b => { const r = b.getBoundingClientRect(); return [b.getAttribute('aria-label'), Math.round(r.width), Math.round(r.height)]; })`);
  check(all.length === 3 && all.every(([l, bw, bh]) => l === "Full screen" && bw >= 40 && bh >= 40), "tablet: every tile's header has “Full screen”", all);
  await tab.shot(`${SHOTS}/tablet-tiles.png`);
  const was = await look(tab);
  await watch(tab);
  await tab.click(button(t[2]));
  await sleep(900);
  const seen = await watched(tab);
  let f = await look(tab);
  check(inView(f).length === 1 && inView(f)[0].id === t[2] && inView(f)[0].w > f.W - 20, "tablet: it fills the mosaic", inView(f));
  check(seen.length > 4 && seen.filter((q) => inView(q).length < 1).length === 0, "tablet: …never an empty screen on the way");
  await tab.shot(`${SHOTS}/tablet-full.png`);
  await tab.eval(`history.back()`);
  await sleep(900);
  f = await look(tab);
  check(JSON.stringify(f.panes.map((q) => [q.id, round(q.l), round(q.w)])) === JSON.stringify(was.panes.map((q) => [q.id, round(q.l), round(q.w)])), "tablet: back shows all tiles as they were");
  await tab.click(`[data-pane-id="${t[0]}"] .opts-btn`);
  await tab.waitFor(`document.querySelector('.tile-opts .act-btn')`, 8000).catch(() => {});
  const more = await tab.eval(`[...document.querySelectorAll('.tile-opts .act-btn')].map(e => e.textContent.trim())`);
  check(more.includes("Close") && !more.includes("Full screen"), "tablet: the options don't offer it a second time", more);
  check(!tab.errors.length, "tablet: no page errors", tab.errors);
  await tab.close();

  // ── a computer: headers stay quiet, the button only leads back ──
  console.log("— desktop (1440×900)");
  const d = await device();
  await d.viewport(1440, 900, false, 1);
  await signIn(d, "Pair desktop");
  await setup(d, CHATS.slice(0, 3));
  check(!(await d.eval(`!!document.querySelector('.pane .head-max')`)), "desktop: no extra button in the headers");
  const one = (await order(d))[1];
  await ws(d, `m.toggleMaximize('${one}')`);
  await sleep(700);
  check((await d.eval(`document.querySelector('${button(one)}')?.getAttribute('aria-label')`)) === "Restore tile", "desktop: a tile that fills the mosaic has Restore");
  await d.shot(`${SHOTS}/desktop-full.png`);
  check(!d.errors.length, "desktop: no page errors", d.errors);
  await d.close();
  finish();
});
