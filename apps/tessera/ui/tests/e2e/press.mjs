// A press shows what was pressed: where one tile stands, a chat from the list, one that was searched for and a new one take
// its place, unless both keep 900 px. Where there are more, one comes beside them while all keep 640 by 440, else the one
// looked at gives way. What gave way comes back with Back and with "Reopen closed tile", and what was half written in it
// stays with its chat, also when its tile was closed. Beside on purpose, always: Ctrl, the middle button, "Open beside",
// Alt+Enter. A laptop, a large screen, a tablet both ways, an unfolded phone; by code: tests/back-trail.test.mjs.
import { BESIDE, SHOTS, check, device, finish, menuPick, mock, run, signIn, sleep } from "./cdp.mjs";

const A = "ses_2b7e91c04d5a", B = "ses_7a1c5e93b2d0", C = "ses_9e41b7d05c2a", D = "ses_6f2c0a9d3e18", E = "ses_8c1f2a9d4e70";
const ALT = 1, CTRL = 2, SHIFT = 8;
const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then((m) => { ${js} })`);
const title = (p, id) => p.eval(`__mod('lib/store.ts').then((m) => m.state.sessions['${id}'].info.title)`);
/** What stands on the screen, from left to right: which chat, and its size. The one in use is marked. */
const tiles = (p) => ws(p, `return [...document.querySelectorAll('.workspace .pane')].map((e) => ({ e, r: e.getBoundingClientRect(), id: e.dataset.paneId })).filter(({ e, r, id }) => m.workspace.panes[id] && e.getClientRects().length && r.right > 1 && r.left < innerWidth - 1).sort((a, b) => a.r.left - b.r.left || a.r.top - b.r.top).map(({ r, id }) => { const c = m.workspace.panes[id].content; return { what: (c.type === 'chat' ? c.sessionId ?? 'new' : c.type), here: id === m.workspace.focused(), w: Math.round(r.width), h: Math.round(r.height), full: r.width > document.querySelector('.workspace').getBoundingClientRect().width - 20 }; });`);
const whats = async (p) => (await tiles(p)).map((t) => t.what).join();
/** One tile over the whole width shows it. */
const only = (l, what) => l.length === 1 && l[0].what === what && l[0].full;
const start = async (name, w, h, touch = false) => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const p = await device();
  await p.viewport(w, h, touch, touch ? 2 : 1);
  await signIn(p, name);
  await p.waitFor(`performance.getEntriesByType('resource').some((e) => /lib\\/trail/.test(e.name))`, 15000);
  await sleep(400);
  p.touch = touch;
  return p;
};
/** The middle of a chat's row in the list: beside the chats, or (where they cover each other) the drawer. */
const row = async (p, id) => {
  if (await p.eval(`!document.querySelector('.sidebar:not(.drawer)')?.getClientRects().length && !document.querySelector('.drawer-layer.open')`)) { await p.eval(`__mod('lib/ui.ts').then((m) => m.setDrawerOpen(true))`); await sleep(450); }
  const name = JSON.stringify(await title(p, id));
  const at = `[...document.querySelectorAll('.sidebar .srow-chat')].find((r) => r.getClientRects().length && r.querySelector('.srow-main')?.getAttribute('aria-label')?.startsWith(${name}))`;
  await p.waitFor(at, 6000);
  return p.eval(`(() => { const r = ${at}; r.scrollIntoView({ block: 'nearest' }); const q = r.querySelector('.srow-main').getBoundingClientRect(); return [q.x + 40, q.y + q.height / 2]; })()`);
};
const pick = async (p, id, mods = 0) => {
  const [x, y] = await row(p, id);
  await (p.touch ? p.tap(x, y) : p.mouse(x, y, mods));
  await sleep(500);
};
const back = async (p) => { await p.eval(`history.back()`); await sleep(500); };
const box = (p) => p.eval(`document.querySelector('.pane.focused .composer textarea')?.value ?? null`);
const write = async (p, words) => { await p.eval(`document.querySelector('.pane.focused .composer textarea').focus()`); await p.type(words); await sleep(150); };

run(async () => {
  // ── a laptop: one chat after the other, never squeezed beside ──
  console.log("— laptop");
  let p = await start("Laptop", 1536, 864);
  await pick(p, A);
  await write(p, "half a sentence");
  await pick(p, B);
  let l = await tiles(p);
  check(only(l, B), "a chat picked in the list takes the place of the one that was open, over the whole width", l);
  await p.shot(`${SHOTS}/press-laptop.png`);
  const rowOf = async (id) => p.eval(`[...document.querySelectorAll('.sidebar .srow-chat')].find((r) => r.querySelector('.srow-main').getAttribute('aria-label').startsWith(${JSON.stringify(await title(p, id))})).textContent`);
  check(/Draft/.test(await rowOf(A)), "the one that gave way says in the list that something is begun there", await rowOf(A));
  await back(p);
  l = await tiles(p);
  check(only(l, A) && (await box(p)) === "half a sentence", "Back brings it back, with what was half written", [l, await box(p)]);
  await pick(p, B);
  await p.key("T", "KeyT", CTRL | SHIFT, 84);
  await sleep(500);
  l = await tiles(p);
  check(only(l, A) && (await box(p)) === "half a sentence", "…and so does \"Reopen closed tile\"", [l, await box(p)]);
  await p.click(".topbar .tb-new-main");
  await sleep(400);
  l = await tiles(p);
  check(only(l, "new") && (await box(p)) === "", "New chat takes its place too", l);
  await pick(p, B);
  await p.key("n", "KeyN", CTRL, 78);
  await sleep(400);
  check(only(await tiles(p), "new"), "…and so does its key", await tiles(p));
  await back(p);
  check(only(await tiles(p), B), "…from where Back leads to the chat before", await tiles(p));
  await p.key("k", "KeyK", CTRL, 75);
  await p.waitFor(`document.activeElement?.closest('.palette')`);
  await p.type(await title(p, C));
  await p.waitFor(`document.querySelector('.palette-item.active')?.textContent.includes(${JSON.stringify(await title(p, C))})`, 6000);
  await p.key("Enter", "Enter", 0, 13);
  await sleep(500);
  check(only(await tiles(p), C), "a chat that was searched for stands there alone", await tiles(p));

  console.log("— beside on purpose");
  await pick(p, A, BESIDE);
  l = await tiles(p);
  check(l.map((t) => t.what).join() === [C, A].join() && l[1].here && (await box(p)) === "half a sentence", "Ctrl and a press: beside it, with the words begun there", [l, await box(p)]);
  // Two are there on purpose and stay two: the one looked at gives way.
  await pick(p, B);
  l = await tiles(p);
  check(l.map((t) => t.what).join() === [C, B].join() && l[1].here, "a plain press where two stand takes the place of the one looked at, the other stays", l);
  await back(p);
  check((await whats(p)) === [C, A].join() && (await box(p)) === "half a sentence", "…and Back undoes that", [await whats(p), await box(p)]);
  const [x, y] = await row(p, D);
  for (const type of ["mousePressed", "mouseReleased"]) await p.send("Input.dispatchMouseEvent", { type, x, y, button: "middle", clickCount: 1 });
  await sleep(500);
  l = await tiles(p);
  check(l.length === 3 && l.find((t) => t.here).what === D, "the middle button: beside them", l);
  await p.eval(`(() => { const r = [...document.querySelectorAll('.sidebar .srow-chat')].find((r) => r.querySelector('.srow-main').getAttribute('aria-label').startsWith(${JSON.stringify(await title(p, B))})); r.scrollIntoView({ block: 'nearest' }); r.querySelector('.srow-more').click(); })()`);
  await menuPick(p, "Open beside");
  await sleep(500);
  l = await tiles(p);
  check(l.length === 4 && l.find((t) => t.here).what === B, "\"Open beside\" in the row's menu: beside them", l);
  await p.key("Enter", "Enter", ALT, 13);
  await sleep(500);
  l = await tiles(p);
  check(l.length === 5 && l.find((t) => t.here).what === "new", "Alt+Enter: a new chat beside them", l);

  // ── words half written stay with their chat ──
  console.log("— words");
  await p.close();
  p = await start("Words", 1536, 864);
  await pick(p, A);
  await write(p, "Dear council,");
  await p.click(".pane.focused .head-close");
  await sleep(500);
  check(only(await tiles(p), "new") && (await box(p)) === "" && /Draft/.test(await rowOf(A)), "(a chat closed with X: a start page stands there, the list says \"Draft\")", [await tiles(p), await box(p), await rowOf(A)]);
  await pick(p, A);
  check((await box(p)) === "Dear council,", "opened again it has in its box what was half written there", await box(p));
  // Closed and brought back it is there once, in the tile that shows it.
  await p.click(".pane.focused .head-close");
  await sleep(400);
  await p.key("T", "KeyT", CTRL | SHIFT, 84);
  await sleep(500);
  const held = () => ws(p, `return m.draftsOf().map((box) => m.getDraft('', box)).filter(Boolean)`);
  check((await box(p)) === "Dear council," && (await held()).join("|") === "Dear council,", "closed and reopened it is there once", [await box(p), await held()]);
  // It is still there after the app was closed, in another tile.
  await p.click(".pane.focused .head-close");
  await sleep(700);
  await p.reload(1500);
  await p.waitFor(`document.querySelector('.workspace .pane .composer textarea')`, 20000);
  await sleep(600);
  await pick(p, B);
  await pick(p, A, BESIDE);
  check((await box(p)) === "Dear council,", "…and after the app was opened anew", await box(p));
  // A mosaic closed with it.
  await ws(p, `m.deleteWorkspace(0)`);
  await sleep(500);
  await pick(p, A);
  check((await box(p)) === "Dear council,", "…and after its mosaic was closed", await box(p));
  // Not over other words, and nowhere for a chat that is gone.
  await p.eval(`(() => { const e = document.querySelector('.pane.focused .composer textarea'); e.focus(); e.select(); })()`);
  await p.key("Backspace", "Backspace", 0, 8);
  await sleep(300);
  check(!(await held()).length, "sent or taken out they are nowhere else", await held());

  // ── no mosaic is ever seen empty ──
  console.log("— a start page");
  await p.click(".pane.focused .head-close");
  await sleep(500);
  const begin = await p.eval(`(() => { const w = document.querySelector('.workspace'); return { greets: !!w.querySelector('.pane.focused .hero-title'), x: !!w.querySelector('.head-close')?.getClientRects().length, words: w.innerText }; })()`);
  check(only(await tiles(p), "new") && begin.greets && !begin.x && !/mosaic/i.test(begin.words), "with its last tile closed a mosaic shows a new chat's start page", [await tiles(p), begin]);
  await p.type("it goes on here");
  check((await box(p)) === "it goes on here", "…with the keyboard in its message box", await box(p));
  check(!p.errors.length, "no page errors (laptop)", p.errors);
  await p.close();

  // ── a large screen: beside while there is room ──
  console.log("— large screen");
  p = await start("Large", 2560, 1440);
  for (const id of [A, B, C, D]) await pick(p, id);
  l = await tiles(p);
  check(l.length === 4 && [A, B, C, D].every((id) => l.some((t) => t.what === id)) && l.every((t) => t.w >= 640 && t.h >= 440), "chats picked one after the other stand beside each other, each with its room", l);
  await p.shot(`${SHOTS}/press-large.png`);
  let n = 0;
  for (const id of ["ses_7d3a91e5c4b2", "ses_f01d7e2a9b31", "ses_5a3e8f10c2d9", E]) { await pick(p, id); l = await tiles(p); n += l.every((t) => t.w >= 640 && t.h >= 440) && l.find((t) => t.here)?.what === id ? 1 : 0; }
  check(n === 4, "…as many as have it, then the one looked at gives way: what was pressed is always there", l);
  await p.close();
  p = await start("Full HD", 1920, 1080);
  await pick(p, A);
  await pick(p, B);
  check(only(await tiles(p), B), "a screen where each would have less than 900 px shows one", await tiles(p));
  check(!p.errors.length, "no page errors (large screens)", p.errors);
  await p.close();

  // ── under a finger: a tablet both ways, an unfolded phone ──
  for (const [name, w, h] of [["Tablet across", 1316, 822], ["Tablet upright", 822, 1316], ["Opened Fold", 693, 769]]) {
    console.log(`— ${name}`);
    p = await start(name, w, h, true);
    await pick(p, A);
    await write(p, "on the way");
    await pick(p, B);
    l = await tiles(p);
    check(only(l, B) && !(await p.eval(`!!document.querySelector('.drawer-layer.open')`)), `${name}: a chat picked in the list stands there alone`, l);
    await p.shot(`${SHOTS}/press-${w}.png`);
    await back(p);
    check(only(await tiles(p), A) && (await box(p)) === "on the way", `${name}: Back leads to the one before, with its words`, [await tiles(p), await box(p)]);
    await ws(p, `m.openSession('${B}', { beside: true })`);
    await sleep(500);
    await pick(p, C);
    l = await tiles(p);
    check(l.length === 2 && l.some((t) => t.what === A) && l.find((t) => t.here).what === C, `${name}: with two there the one looked at gives way`, l);
    check(!p.errors.length, `no page errors (${name})`, p.errors);
    await p.close();
  }
  finish();
});
