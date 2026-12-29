// A tablet's own keyboard takes half of its screen. The mosaic stays laid out for the whole screen: a chat pressed while
// somebody writes has its place beside the others, and nothing changes places when the keyboard comes or goes. A tile that
// is too low to be read then (four chats, two by two) has all the height that is left for as long as it is written in.
import { SHOTS, check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";
import { place } from "../../dev/draw-fixture.mjs";

const [A, B, C, D] = ["ses_2b7e91c04d5a", "ses_7a1c5e93b2d0", "ses_9e41b7d05c2a", "ses_6f2c0a9d3e18"];
const [W, H] = [1316, 822];
const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then((m) => { ${js} })`);
/** The tiles that can be seen: which chat, where, and the height its text has. */
const tiles = async (p) => Object.fromEntries((await ws(p, `return [...document.querySelectorAll('.workspace .pane')].filter((e) => m.workspace.panes[e.dataset.paneId] && e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden')
  .map((e) => { const r = e.getBoundingClientRect(), t = e.querySelector('.transcript')?.getBoundingClientRect(); return [m.workspace.panes[e.dataset.paneId].content.sessionId, { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), text: Math.round(t?.height ?? 0) }]; })`)));
const same = (a, b, off = 2) => !!a && !!b && ["x", "y", "w", "h"].every((k) => Math.abs(a[k] - b[k]) <= off);
const all = (a, b) => Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((id) => same(a[id], b[id]));
/** What Android does: the window gets lower, the screen stays. */
const keyboard = async (p, height) => { await p.viewport(W, H - height, true, 2.25, { on: [W, H] }); await sleep(700); };
const box = (id) => `(() => { const e = [...document.querySelectorAll('.workspace .pane')].find((e) => e.dataset.paneId === __tile('${id}')); return e?.querySelector('.composer textarea'); })()`;
const write = async (p, id) => {
  await ws(p, `window.__tile = (id) => m.workspace.order().find((x) => m.workspace.panes[x].content.sessionId === id)`);
  const at = await p.eval(`(() => { const r = ${box(id)}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  await p.tap(...at);
  await sleep(500);
  return p.eval(`document.activeElement === ${box(id)}`);
};
/** A chat pressed in the list. */
const pick = async (p, id) => {
  const name = JSON.stringify(await p.eval(`__mod('lib/store.ts').then((m) => m.state.sessions['${id}'].info.title)`));
  const at = `[...document.querySelectorAll('.sidebar .srow-chat')].find((r) => r.getClientRects().length && r.querySelector('.srow-main')?.getAttribute('aria-label')?.startsWith(${name}))`;
  for (let y = 0; y < 6000 && !(await p.eval(`!!${at}`)); y += 200) { await p.eval(`(() => { [...document.querySelectorAll('.sidebar .sb-scroll')].find((e) => e.getClientRects().length).scrollTop = ${y}; })()`); await sleep(80); }
  const [x, y] = await p.eval(`(() => { const r = ${at}; r.scrollIntoView({ block: 'nearest' }); const q = r.querySelector('.srow-main').getBoundingClientRect(); return [q.x + 40, q.y + q.height / 2]; })()`);
  await p.tap(x, y);
  await sleep(700);
};
const fresh = async (name, w = W, h = H, touch = true) => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const p = await device();
  await p.viewport(w, h, touch, touch ? 2.25 : 1);
  await signIn(p, name);
  await ws(p, `return void m.openSession('${A}', { pane: m.workspace.focused() })`);
  await sleep(600);
  return p;
};
const beside = (p, id, to, zone) => ws(p, `const t = m.workspace.order().find((x) => m.workspace.panes[x].content.sessionId === '${to}'); return void m.openSession('${id}', { pane: t, zone: '${zone}' })`).then(() => sleep(500));

run(async () => {
  console.log("— a chat pressed while somebody writes");
  let p = await fresh("Pressed");
  check(await write(p, A), "the keyboard is in the chat's message box");
  await keyboard(p, 440);
  await pick(p, B);
  let t = await tiles(p);
  check(t[A] && t[B] && t[A].w >= 385 && t[B].w >= 385 && t[A].y === t[B].y, "it stands beside the one that is written in, however little the keyboard leaves", t);
  await keyboard(p, 0);
  t = await tiles(p);
  check(t[A]?.h > 700 && t[B]?.h > 700, "…and both have the whole height when it is gone", t);
  await pick(p, C);
  await pick(p, D);
  const four = await tiles(p);
  check(Object.keys(four).length === 4 && Object.values(four).every((x) => x.h < 400), "four stand two by two", four);

  console.log("— four chats, one is written in");
  const lower = Object.keys(four).find((id) => four[id].y > 300 && four[id].x < 500), upper = Object.keys(four).find((id) => four[id].y < 300 && four[id].x === four[lower].x);
  const others = Object.keys(four).filter((id) => id !== lower && id !== upper);
  await write(p, lower);
  await keyboard(p, 440);
  t = await tiles(p);
  check(t[lower]?.h > 320 && t[lower].text > 180 && same({ ...t[lower], y: 0, h: 0 }, { ...four[lower], y: 0, h: 0 }), "it has all the height that is left, in its own column: one can read what one answers", t);
  check(!t[upper] && others.every((id) => t[id]?.x === four[id].x && t[id].h < 200), "the one above it waits behind it, the other column is as it was", t);
  const known = await ws(p, `return m.seenPanes().split(' ').map((id) => m.workspace.panes[id].content.sessionId)`);
  check(known.length === 3 && !known.includes(upper), "…and what comes in there counts as not seen", known);
  check(await p.eval(`!document.querySelector('.divider, .pane-divider') && document.activeElement === ${box(lower)}`), "nothing lies over it, and the keyboard is still in its box");
  await p.shot(`${SHOTS}/keyboard-room-four.png`);
  const next = others.find((id) => four[id].y < 300);
  check(await write(p, next), "a press on the message box of another");
  t = await tiles(p);
  check(t[next]?.h > 320 && t[lower]?.h < 200 && t[upper]?.h < 200, "…gives that one the height, and the first is in its place again", t);
  await keyboard(p, 0);
  t = await tiles(p);
  check(all(t, four), "the keyboard gone, all four stand as before", { t, four });

  // The field of the list isn't in any of them.
  await p.eval(`document.querySelector('.sidebar input')?.focus()`);
  await keyboard(p, 440);
  t = await tiles(p);
  check(Object.keys(t).length === 4 && Object.values(t).every((x) => x.h < 200), "with the keyboard for the search in the list no tile gets in front of another", t);
  await p.eval(`document.activeElement.blur()`);
  await keyboard(p, 0);
  check(all(await tiles(p), four), "…and they stand as before again", await tiles(p));
  check(!p.errors.length, "no page errors", p.errors.slice(0, 4));
  await p.close();

  console.log("— other mosaics");
  p = await fresh("Three");
  await beside(p, B, A, "right");
  await beside(p, C, B, "bottom");
  let was = await tiles(p);
  await write(p, C);
  await keyboard(p, 440);
  t = await tiles(p);
  check(t[C]?.h > 320 && !t[B] && t[A]?.h > 320 && t[A].x === was[A].x && t[A].w === was[A].w, "a tall one beside two: the one written in has their column, the tall one stays", t);
  await keyboard(p, 0);
  check(all(await tiles(p), was), "…and all as before", await tiles(p));
  await p.close();

  p = await fresh("Wide");
  await beside(p, B, A, "bottom");
  await beside(p, C, A, "right");
  was = await tiles(p);
  check(was[B]?.w > was[A]?.w * 1.8, "(two above, a wide one below)", was);
  await write(p, A);
  await keyboard(p, 440);
  t = await tiles(p);
  check(t[A]?.h > 320 && t[A].w > 1000 && Object.keys(t).length === 1, "a wide one below two isn't cut in half: the one written in has the whole width", t);
  await keyboard(p, 0);
  check(all(await tiles(p), was), "…and all as before", await tiles(p));
  await p.close();

  console.log("— the screen is turned while somebody writes");
  p = await fresh("Turned");
  for (const id of [B, C, D]) await pick(p, id);
  check(await write(p, A), "(the first one is written in)");
  await keyboard(p, 440);
  await p.viewport(H, W - 480, true, 2.25, { on: [H, W] });
  await sleep(1200);
  t = await tiles(p);
  check(t[A]?.h > 320 && t[A].w >= 385 && Object.values(t).every((x) => x.w >= 385), "upright they stand as four do there, and the one that is written in can be read", t);
  await p.viewport(H, W, true, 2.25, { on: [H, W] });
  await sleep(900);
  let up = await tiles(p);
  check(Object.keys(up).length === 4 && Object.keys(t).every((id) => Math.abs(t[id].x - up[id].x) <= 2 && Math.abs(t[id].w - up[id].w) <= 2), "the keyboard gone, nothing changes its column", { t, up });
  check(await write(p, A), "(…again, upright)");
  await p.viewport(H, W - 480, true, 2.25, { on: [H, W] });
  await sleep(700);
  await p.viewport(W, H - 440, true, 2.25, { on: [W, H] });
  await sleep(1200);
  t = await tiles(p);
  check(t[A]?.h > 320 && t[A].w >= 385 && Object.values(t).every((x) => x.w >= 385), "…and on its side again likewise", t);
  // (Android takes its keyboard away while the screen turns, and brings it back a good while later.)
  await p.viewport(H, W, true, 2.25, { on: [H, W] });
  await sleep(400);
  await p.viewport(W, H, true, 2.25, { on: [W, H] });
  await sleep(2600);
  await p.viewport(W, H - 440, true, 2.25, { on: [W, H] });
  await sleep(900);
  t = await tiles(p);
  check(t[A]?.h > 320 && Object.values(t).filter((x) => x.h < 200).length === 2, "…also when the keyboard comes back late", t);
  await keyboard(p, 0);
  t = await tiles(p);
  check(Object.keys(t).length === 4 && Object.values(t).every((x) => x.w >= 385 && x.h > 320), "all four two by two at the end", t);
  check(!p.errors.length, "no page errors (turned)", p.errors.slice(0, 4));
  await p.close();

  console.log("— a page with a field of its own");
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  p = await device();
  await p.viewport(W, H, true, 2.25);
  await signIn(p, "Page");
  const made = await mock("/__mock/draw-chat", { title: "A form", turns: [{ q: "A form for the order?", steps: [{ show: "form", title: "Order", html: `<style>body{margin:0;height:300px}</style><input id="n" style="position:absolute;left:20px;top:20px;width:200px;height:44px" placeholder="Name">` }], answer: `Here:\n\n${place("form")}` }] });
  await ws(p, `return void m.openSession('${made.session.id}', { pane: m.workspace.focused() })`);
  await sleep(500);
  await pick(p, A);
  await pick(p, B);
  await ws(p, `return void m.openBoard('${made.boards.form}')`);
  await p.waitFor(`document.querySelector('.pane .board iframe')`, 15000);
  await sleep(1500);
  const page = () => p.eval(`(() => { const e = document.querySelector('.pane .board'), r = e?.closest('.pane').getBoundingClientRect(), f = e?.querySelector('iframe')?.getBoundingClientRect(); return e && { h: Math.round(r.height), y: Math.round(r.y), f: f && [f.x, f.y] }; })()`);
  const before = await page();
  check(before?.h < 400, "(four tiles, one is a page an agent shows)", before);
  await p.tap(before.f[0] + 100, before.f[1] + 42);
  await sleep(500);
  check(await p.eval(`document.activeElement?.tagName === 'IFRAME'`), "(its field is pressed)", await p.eval(`document.activeElement?.tagName`));
  await keyboard(p, 440);
  const now = await page();
  check(now?.h > 320, "it has all the height that is left as well", [before, now]);
  await keyboard(p, 0);
  check(JSON.stringify(await page()) === JSON.stringify(before), "…and stands as before when the keyboard is gone", [await page(), before]);
  check(!p.errors.length, "no page errors (page)", p.errors.slice(0, 4));
  await p.close();

  console.log("— the keyboard put away");
  // Android's Back puts the keyboard away first, and the box keeps the focus. Another chat that then comes into this tile
  // must not call the keyboard up again: nobody asked for it.
  p = await fresh("Away");
  const said = () => p.eval(`(() => { const e = document.querySelector('.pane.focused'); return { fresh: !!e?.querySelector('.hero'), chat: !!e?.querySelector('.transcript .item'), field: document.activeElement?.matches('textarea, input') ?? false }; })()`);
  await ws(p, `return void m.newChat()`);
  await sleep(600);
  const own = `document.querySelector('.pane.focused .composer textarea')`;
  const press = async () => { const [x, y] = await p.eval(`(() => { const r = ${own}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`); await p.tap(x, y); await sleep(500); return p.eval(`document.activeElement === ${own}`); };
  check(await press(), "(the box of a new chat is pressed)");
  await pick(p, B);
  let on = await said();
  check(on.chat && !on.fresh && !on.field, "a chat picked in the list takes the new one's place, without the keyboard", on);
  check(await press(), "(now its own box is pressed)");
  await p.eval(`history.back()`);
  await sleep(1000);
  on = await said();
  check(on.fresh && !on.field, "Back leads to the new chat again, without the keyboard", on);
  // One that something is written in stays, and Back leads to the chat beside it: that one's box doesn't take the keyboard either.
  await pick(p, B);
  await pick(p, C);
  check(await press(), "(a chat beside another, its box is pressed)");
  await p.type("words");
  await p.eval(`history.back()`);
  await sleep(1000);
  const lit = await p.eval(`[...document.querySelectorAll('.sidebar .srow')].filter((e) => e.getClientRects().length && getComputedStyle(e).backgroundColor !== 'rgba(0, 0, 0, 0)').length`);
  const both = await ws(p, `return { at: m.workspace.panes[m.workspace.focused()].content.sessionId, tiles: m.workspace.order().map((id) => m.workspace.panes[id].content.sessionId) }`);
  check(both.at === B && both.tiles.join() === [A, B, C].join() && !(await said()).field, "Back from a chat with words in it: both stay, one is in the other, without the keyboard", [both, await said()]);
  check(lit === 1, "…and only that one is lit in the list, not the one a finger was on last", lit);
  check(!p.errors.length, "no page errors (away)", p.errors.slice(0, 4));
  await p.close();

  // A page an agent shows gives the keyboard back to the message box after a press in it. Put away before, it would come up for
  // that, and who presses something in a page then writes nothing.
  p = await fresh("Model");
  const model = await mock("/__mock/draw-chat", { title: "A model", turns: [{ q: "Two sizes to compare?", steps: [{ show: "model", title: "Sizes", html: `<style>body{margin:0;height:120px}</style><button style="position:absolute;left:20px;top:20px;width:300px;height:44px">Taller</button>` }], answer: `Here:\n\n${place("model")}` }] });
  await ws(p, `return void m.openSession('${model.session.id}', { pane: m.workspace.focused() })`);
  const frame = `document.querySelector('.pane.focused .md-answer .ivis .ready iframe')`;
  await p.waitFor(frame, 15000);
  await sleep(600);
  // What calls the keyboard up on a touch screen: a field that is given the focus.
  await p.eval(`(() => { const focus = HTMLElement.prototype.focus; window.__called = 0; HTMLElement.prototype.focus = function (...a) { if (this.matches('textarea, input')) window.__called++; return focus.apply(this, a); }; })()`);
  const inPage = async () => {
    await p.eval(`window.__called = 0`);
    const [x, y] = await p.eval(`(() => { const r = ${frame}.getBoundingClientRect(); return [r.x + 170, r.y + 42]; })()`);
    await p.tap(x, y);
    await sleep(700);
    return p.eval(`({ called: window.__called, on: document.activeElement === ${own} ? 'box' : document.activeElement.tagName })`);
  };
  check(await press(), "(the box of a chat with a page in it is pressed)");
  await keyboard(p, 440);
  await keyboard(p, 0);
  on = await inPage();
  check(on.called === 0 && on.on === "BODY", "a press in the page doesn't call up a keyboard that was put away", on);
  check(await press(), "(the box again)");
  await keyboard(p, 440);
  on = await inPage();
  check(on.on === "box", "while it is up it stays up, for the box", on);
  await keyboard(p, 0);
  // With real keys no keyboard comes up on the screen, and Enter still sends what is written.
  check(await press(), "(and with real keys)");
  await p.key("x", "KeyX");
  on = await inPage();
  check(on.on === "box", "who writes with real keys has the box back after a press in the page", on);
  check(!p.errors.length, "no page errors (model)", p.errors.slice(0, 4));
  await p.close();

  console.log("— a window made lower");
  // Two apps share the tablet's screen, and this one is made lower with the focus still in a field: nobody can tell that from
  // a keyboard. The one that was written in has the height, and as soon as nobody writes they share what there is.
  p = await fresh("Shared");
  await beside(p, B, A, "bottom");
  await write(p, A);
  await sleep(1700);
  await keyboard(p, 440);
  t = await tiles(p);
  check(t[A]?.h > 320 && !t[B], "on a tablet, with the focus in a field: that one has the height", t);
  await p.eval(`document.activeElement.blur()`);
  await sleep(1100);
  t = await tiles(p);
  check(t[A]?.h < 200 && t[B]?.h < 200, "…and both share it as soon as nobody writes", t);
  await p.close();

  p = await fresh("Window", 1440, 900, false);
  await beside(p, B, A, "bottom");
  await p.eval(`document.querySelector('.pane.focused .composer textarea').focus()`);
  await p.viewport(1440, 520);
  await sleep(900);
  t = await tiles(p);
  check(t[A]?.h < 260 && t[B]?.h < 260 && t[A].h > 180, "on a computer it is no keyboard: both tiles share what there is", t);
  check(!p.errors.length, "no page errors", p.errors.slice(0, 4));
  await p.close();
  finish();
});
