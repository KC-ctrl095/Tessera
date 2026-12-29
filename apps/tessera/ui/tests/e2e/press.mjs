// A press shows what was pressed, and nothing that stands there goes for it: from the list, the search, New, a bot, a
// notification. It gets a tile of its own beside the others while each can still be read. Where there is no such room it is
// added all the same and stands alone in front, on this device only, the others one mark in the top bar away. An unfolded
// phone and an upright tablet show it right beside the one that was looked at, a phone gives it a page of its own. Where
// nine stand, the one looked at the longest ago makes room. Into the tile one looks at only on purpose: the row's menu,
// Ctrl+Enter in the search. By code, with more sizes: tests/back-trail.test.mjs.
import { BESIDE, SHOTS, check, device, finish, menuPick, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const CHATS = ["ses_2b7e91c04d5a", "ses_7a1c5e93b2d0", "ses_9e41b7d05c2a", "ses_6f2c0a9d3e18", "ses_7d3a91e5c4b2", "ses_5a3e8f10c2d9", "ses_91d0c3e7a8b2", "ses_73f2c8a1e6d4", "ses_8c1f2a9d4e70", "ses_1d9e4b7a0c52", "ses_a6c3f0e82b19"];
const [A, B, C, D, E] = CHATS;
const ALT = 1, CTRL = 2, SHIFT = 8;
const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then((m) => { ${js} })`);
const title = (p, id) => p.eval(`__mod('lib/store.ts').then((m) => m.state.sessions['${id}'].info.title)`);
/** What can be seen, from left to right: which chat, and its size. The one in use is marked. */
const tiles = (p) => ws(p, `return [...document.querySelectorAll('.workspace .pane')].map((e) => ({ e, r: e.getBoundingClientRect(), id: e.dataset.paneId })).filter(({ e, r, id }) => m.workspace.panes[id] && e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden' && r.right > 1 && r.left < innerWidth - 1).sort((a, b) => a.r.left - b.r.left || a.r.top - b.r.top).map(({ r, id }) => { const c = m.workspace.panes[id].content; return { what: (c.type === 'chat' ? c.sessionId ?? 'new' : c.type), here: id === m.workspace.focused(), w: Math.round(r.width), h: Math.round(r.height), full: r.width > document.querySelector('.workspace').getBoundingClientRect().width - 20 }; });`);
/** Everything that stands in the mosaic, in view or not. */
const all = (p) => ws(p, `return m.workspace.order().map((id) => { const c = m.workspace.panes[id].content; return c.type === 'chat' ? c.sessionId ?? 'new' : c.type; })`);
const same = (a, b) => [...a].sort().join() === [...b].sort().join();
/** One tile over the whole width shows it. */
const only = (l, what) => l.length === 1 && l[0].what === what && l[0].full;
/** (The space between two tiles is off their size.) */
const readable = (t) => t.w >= 385 && t.h >= 315;
const marks = (p) => p.eval(`[...document.querySelectorAll('.topbar > .ws-dots button')].map((e) => { const r = e.getBoundingClientRect(); return { on: e.classList.contains('on'), can: !e.disabled, x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height }; })`);
const start = async (name, w, h, dpr = 0, from) => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  return join(name, w, h, dpr, from);
};
/** One more device at the same server. `from`: the size it has when it starts (a phone, before it is unfolded). */
const join = async (name, w, h, dpr = 0, from) => {
  const p = await device();
  await p.viewport(...(from ?? [w, h]), !!dpr, dpr || 1);
  await signIn(p, name);
  await p.waitFor(`performance.getEntriesByType('resource').some((e) => /lib\\/trail/.test(e.name))`, 15000);
  await sleep(400);
  if (from) await p.viewport(w, h, true, dpr), await sleep(500);
  p.touch = !!dpr;
  return p;
};
const look = async (p, name) => {
  for (const theme of ["dark", "light"]) {
    await p.theme(theme);
    await sleep(350);
    await p.shot(`${SHOTS}/press/${name}-${theme}.png`);
  }
  await p.theme("dark");
  await sleep(150);
};
/** The middle of a chat's row in the list: beside the chats, or (where it covers them) in the drawer. */
const row = async (p, id, more = false) => {
  if (await p.eval(`!document.querySelector('.sidebar:not(.drawer)')?.getClientRects().length && !document.querySelector('.drawer-layer.open')`)) { await p.eval(`__mod('lib/ui.ts').then((m) => m.setDrawerOpen(true))`); await sleep(450); }
  const name = JSON.stringify(await title(p, id));
  const at = `[...document.querySelectorAll('.sidebar .srow-chat')].find((r) => r.getClientRects().length && r.querySelector('.srow-main')?.getAttribute('aria-label')?.startsWith(${name}))`;
  // (Only the rows in view are there.)
  for (let y = 0; y < 6000 && !(await p.eval(`!!${at}`)); y += 250) { await p.eval(`(() => { [...document.querySelectorAll('.sidebar .sb-scroll')].find((e) => e.getClientRects().length).scrollTop = ${y}; })()`); await sleep(80); }
  await p.waitFor(at, 6000);
  return p.eval(`(() => { const r = ${at}; r.scrollIntoView({ block: 'nearest' }); const q = r.querySelector('${more ? ".srow-more" : ".srow-main"}').getBoundingClientRect(); return [q.x + ${more ? "q.width / 2" : "40"}, q.y + q.height / 2]; })()`);
};
const press = async (p, x, y, mods = 0) => { await (p.touch ? p.tap(x, y) : p.mouse(x, y, mods)); await sleep(450); };
const pick = async (p, id, mods = 0) => press(p, ...(await row(p, id)), mods);
const menu = async (p, id, label) => { await press(p, ...(await row(p, id, true))); await menuPick(p, label, p.touch); await sleep(500); };
const back = async (p) => { await p.eval(`history.back()`); await sleep(500); };
const box = (p) => p.eval(`document.querySelector('.pane.focused .composer textarea')?.value ?? null`);
const write = async (p, words) => { await p.eval(`document.querySelector('.pane.focused .composer textarea').focus()`); await p.type(words); await sleep(150); };
const rowText = async (p, id) => p.eval(`[...document.querySelectorAll('.sidebar .srow-chat')].find((r) => r.querySelector('.srow-main').getAttribute('aria-label').startsWith(${JSON.stringify(await title(p, id))})).textContent`);
const search = async (p, id, mods = 0) => {
  await p.key("k", "KeyK", CTRL, 75);
  await p.waitFor(`document.activeElement?.closest('.palette')`);
  await p.type(await title(p, id));
  await p.waitFor(`document.querySelector('.palette-item.active')?.textContent.includes(${JSON.stringify(await title(p, id))})`, 6000);
  await p.key("Enter", "Enter", mods, 13);
  await sleep(500);
};
const reopen = async (p) => { await p.eval(`__mod('lib/reopen.ts').then((m) => m.reopenTile())`); await sleep(500); };

run(async () => {
  let p, l;
  // ── the list beside the chats: a tablet under a finger, three laptops, a larger screen ──
  // `beside`: so many can be read side by side there. One more is added all the same, and stands alone in front.
  for (const [name, w, h, dpr, beside, stops] of [
    ["tablet", 1316, 822, 2.25, 4, [1, 2, 3, 4, 5, 6, 9]],
    ["tablet-bars", 1316, 737, 2.25, 4, [3, 4, 5]],
    ["laptop-1366", 1366, 768, 0, 4, [2, 4, 5]],
    ["laptop-1440", 1440, 900, 0, 4, [2, 4, 5]],
    ["laptop-1536", 1536, 864, 0, 6, [2, 6, 7]],
    ["screen-1920", 1920, 1000, 0, 8, [2, 5, 8, 9]],
  ]) {
    console.log(`— ${name}, ${w} by ${h}`);
    p = await start(name, w, h, dpr);
    for (let n = 1; n <= stops.at(-1); n++) {
      const id = CHATS[n - 1];
      await pick(p, id);
      if (!stops.includes(n)) continue;
      l = await tiles(p);
      const has = await all(p);
      check(same(has, CHATS.slice(0, n)), `${n} pressed one after the other: ${n === 1 ? "it stands there" : "all of them stand there"}`, has);
      if (n <= beside) check(l.length === n && l.every(readable) && l.find((t) => t.here)?.what === id, `…${n} side by side, each can be read, the last one is in use`, l);
      else check(only(l, id) && (await marks(p)).map((m) => +m.on).join("") === has.map((x) => +(x === id)).join(""), `…the ${n}th alone in front, over the whole width, a mark for each in the top bar`, [l, (await marks(p)).map((m) => +m.on).join("")]);
      if (["tablet", "laptop-1366", "laptop-1440"].includes(name)) await look(p, `${name}-${n}`);
    }
    if (name === "tablet") {
      // Nine there, one alone in front. The others are one press on their mark away, for a finger too.
      const list = await all(p), m = await marks(p);
      check(m.length === 9 && m.every((x) => x.can && x.w >= 32 && x.h >= 40), "a finger can press the marks", m[0]);
      if (m.length) await press(p, m[0].x, m[0].y);
      l = await tiles(p);
      check(only(l, list[0]), "a mark brings its chat to the front, over the whole width", l);
      // Another device shows the same mosaic: nothing went there, and nothing stands in front of the others.
      const desk = await join("Computer", 1920, 1080);
      await sleep(1200);
      check(same(await all(desk), CHATS.slice(0, 9)), "a computer with the same mosaic has all nine", await all(desk));
      check((await tiles(desk)).length === 9, "…and shows them side by side: who stands in front on the tablet is the tablet's own", (await tiles(desk)).length);
      await desk.close();
      // The one before the last is pressed in the list: it stands there already, no second tile.
      await pick(p, CHATS[7]);
      check(only(await tiles(p), CHATS[7]) && (await all(p)).length === 9, "a chat that stands there already comes to the front, none is added", await all(p));
      if (await p.eval(`!!document.querySelector('.pane.focused .head-max')`)) await p.click(".pane.focused .head-max");
      await sleep(500);
      check((await tiles(p)).length === 9, "the button in its header shows them all side by side", (await tiles(p)).length);
    }
    check(!p.errors.length, `no page errors (${name})`, p.errors);
    await p.close();
  }

  // ── one more than can be read: Back, the X, the tenth ──
  console.log("— a full tablet");
  p = await start("Full tablet", 1316, 822, 2.25);
  for (const id of CHATS.slice(0, 4)) await pick(p, id);
  const four = await tiles(p);
  await pick(p, E);
  await back(p);
  // (Pressed at the same spot at once, it would count as the second half of one press.)
  await sleep(500);
  l = await tiles(p);
  check(l.length === 4 && l.every((t, i) => t.what === four[i].what && t.w === four[i].w && t.h === four[i].h), "Back takes the fifth away again, and the four stand as they did", l);
  await pick(p, E);
  if (await p.eval(`!!document.querySelector('.pane.focused .head-close')`)) await p.click(".pane.focused .head-close");
  await sleep(500);
  l = await tiles(p);
  check(l.length === 4 && same(l.map((t) => t.what), CHATS.slice(0, 4)), "…and so does its X", l);
  await pick(p, A);
  if (await p.eval(`!!document.querySelector('.pane.focused .composer textarea')`)) await write(p, "half a sentence");
  for (const id of CHATS.slice(4, 9)) await pick(p, id);
  await pick(p, CHATS[9]);
  let has = await all(p);
  check(has.length === 9 && !has.includes(B) && only(await tiles(p), CHATS[9]), "where nine stand, the one looked at the longest ago makes room for the tenth: not the one in front, not the one with something begun in it", has);
  await reopen(p);
  check((await all(p)).includes(B) && (await all(p)).includes(A), "\"Reopen closed tile\" brings it back", await all(p));
  check(!p.errors.length, "no page errors (full tablet)", p.errors);
  await p.close();

  // ── the one in front goes ──
  console.log("— the one in front is closed");
  p = await start("Closing", 1316, 822, 2.25);
  for (const id of CHATS.slice(0, 7)) await pick(p, id);
  const shut = async () => { const r = await p.eval(`(() => { const r = document.querySelector('.pane.focused .head-close').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`); await p.tap(...r); await sleep(900); return tiles(p); };
  for (const k of [5, 4]) {
    l = await shut();
    check(only(l, CHATS[k]), `with its X the one before it is there again, over the whole width (${k + 1} left)`, l);
  }
  // (Side by side they would be five, hardly to be read.) To another one by its mark: its X leads to the one before that.
  const mark = (await marks(p))[(await all(p)).indexOf(B)];
  await press(p, mark.x, mark.y);
  check(only(await tiles(p), B), "(another one, by its mark)", await tiles(p));
  // The mosaic's own tab: all of them, and pressed on one's header twice that one alone again.
  await p.eval(`document.querySelector('.topbar .ws-pill.active').scrollIntoView()`);
  const tab = await p.eval(`(() => { const r = document.querySelector('.topbar .ws-pill.active').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  await press(p, ...tab);
  l = await tiles(p);
  check(l.length === 5 && l.find((t) => t.here)?.what === B, "a press on the tab of the mosaic one is in shows all its tiles", l);
  await press(p, ...tab);
  check((await tiles(p)).length === 5, "…and pressed again they stay", (await tiles(p)).length);
  await pick(p, CHATS[7]);
  check(only(await tiles(p), CHATS[7]), "(one more, alone in front)", await tiles(p));
  l = await shut();
  check(l.length === 5, "closed, the five are back: so they stood before", l);
  check(!p.errors.length, "no page errors (closing)", p.errors);
  await p.close();

  // ── what is shown while one stands in front ──
  // What one asks for oneself is on the screen. What an agent shows doesn't take the chat away: it stands behind it, and its card says so.
  for (const [name, w, h, dpr] of [["tablet", 1316, 822, 2.25], ["phone", 412, 915, 2.625]]) {
    console.log(`— shown while one is in front, ${name}`);
    p = await start(`Shown ${name}`, w, h, dpr);
    for (const id of [B, C, D, E, A]) await pick(p, id);
    check(only(await tiles(p), A), "(five chats, the last one alone in front)", await tiles(p));
    const script = await wsClient("Script");
    await script.rpc("send", { session_id: A, content: [{ type: "text", text: "write a note about the rack and show it" }] });
    const card = `[...document.querySelectorAll('.pane.focused .note-card')].at(-1)`;
    await p.waitFor(`${card}?.disabled === false`, 25000).catch(() => {});
    await p.waitFor(`__mod('lib/store.ts').then((m) => m.state.sessions['${A}'].info.status === 'idle')`, 25000).catch(() => {});
    await sleep(900);
    l = await tiles(p);
    // (A phone doesn't even put it in its row by itself.)
    check(only(l, A) && (await all(p)).includes("note") === (name === "tablet"), "a note an agent shows leaves the chat where it is", [l, await all(p)]);
    const said = await p.eval(`${card}?.innerText`);
    check(/Open/.test(said ?? "") && !/On screen/.test(said ?? ""), "…and its card offers it", said);
    const at = await p.eval(`(() => { const c = ${card}; c.scrollIntoView({ block: 'center' }); const r = c.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    await press(p, ...at);
    await sleep(400);
    check(only(await tiles(p), "note"), "one press on it, and the note is on the screen", await tiles(p));
    await pick(p, A);
    await write(p, "/show 127.0.0.1:7991/docs");
    await p.key("Enter", "Enter", 0, 13);
    if (name === "phone") await p.click(".pane.focused .send-btn").catch(() => {});
    await sleep(1600);
    l = await tiles(p);
    check(only(l, "whiteboard") && (await box(p)) === null, "a page one asks for is on the screen at once", l);
    await back(p);
    check(only(await tiles(p), A), "…and Back leads to the chat it was asked for in", await tiles(p));
    script.close();
    check(!p.errors.length, `no page errors (shown, ${name})`, p.errors);
    await p.close();
  }

  // ── two at a time: a tablet upright, an unfolded phone ──
  for (const [name, w, h, dpr, from] of [["tablet-upright", 822, 1316, 2.25], ["unfolded", 693, 769, 2, [344, 882]]]) {
    console.log(`— ${name}, ${w} by ${h}`);
    p = await start(name, w, h, dpr, from);
    await pick(p, A);
    check(only(await tiles(p), A), "the first one stands there alone", await tiles(p));
    if (await p.eval(`!!document.querySelector('.pane.focused .composer textarea')`)) await write(p, "on the way");
    let last = A;
    for (const id of [B, C, D]) {
      await pick(p, id);
      l = await tiles(p);
      check(l.length === 2 && l[0].what === last && l[1].what === id && l[1].here && !(await p.eval(`!!document.querySelector('.drawer-layer.open')`)), "one more: right beside the one that was looked at, both on the screen", l);
      if (id !== C) await look(p, `${name}-${id === B ? 2 : 4}`);
      last = id;
    }
    check(same(await all(p), [A, B, C, D]), "all four are there", await all(p));
    await back(p);
    l = await tiles(p);
    check(l.at(-1)?.what === C && same(await all(p), [A, B, C]), "Back takes the last one away again", [l, await all(p)]);
    check(!p.errors.length, `no page errors (${name})`, p.errors);
    await p.close();
  }

  // ── a phone, and the cover of a folded one: a page of its own ──
  for (const [name, w, h, dpr] of [["phone", 412, 915, 2.625], ["cover", 344, 882, 2.5]]) {
    console.log(`— ${name}, ${w} by ${h}`);
    p = await start(name, w, h, dpr);
    await pick(p, A);
    if (await p.eval(`!!document.querySelector('.pane.focused .composer textarea')`)) await write(p, "on the way");
    await pick(p, B);
    l = await tiles(p);
    check(only(l, B) && !(await p.eval(`!!document.querySelector('.drawer-layer.open')`)), "a chat picked in the list is at once on the screen", l);
    check((await all(p)).join() === [A, B].join(), "…on a page of its own, right after the one before", await all(p));
    await look(p, `${name}-2`);
    // One swipe away.
    const y = h / 2;
    await p.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 60, y }] });
    for (let k = 1; k <= 10; k++) { await p.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 60 + ((w - 100) * k) / 10, y }] }); await sleep(16); }
    await p.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await sleep(600);
    check(only(await tiles(p), A) && (await box(p)) === "on the way", "the one before is one swipe away, with what was begun in it", [await tiles(p), await box(p)]);
    await pick(p, C);
    check((await all(p)).join() === [A, C, B].join(), "the next one stands right after the one that was looked at", await all(p));
    await back(p);
    check(await p.eval(`!!document.querySelector('.drawer-layer.open')`), "Back leads to the list it was picked in", await tiles(p));
    // A new chat, and once more: the one nobody has used is used.
    await p.eval(`__mod('lib/ui.ts').then((m) => m.setDrawerOpen(false))`);
    await sleep(450);
    await p.click(".pane.focused .head-new");
    await sleep(450);
    await p.click(".pane.focused .head-new");
    await sleep(450);
    check(only(await tiles(p), "new") && (await all(p)).length === 4, "New: a page of its own too, and pressed again it is still that one", await all(p));
    check(!p.errors.length, `no page errors (${name})`, p.errors);
    await p.close();
  }

  // ── wherever it is pressed ──
  console.log("— every way in");
  p = await start("Ways in", 1536, 864);
  await pick(p, A);
  await write(p, "half a sentence");
  await p.click(".topbar .tb-new-main");
  await sleep(400);
  check(same(await all(p), [A, "new"]), "New chat stands beside the one that is there", await all(p));
  await p.key("n", "KeyN", CTRL, 78);
  await sleep(400);
  check(same(await all(p), [A, "new"]), "…its key too, and one nobody has used yet is used", await all(p));
  await search(p, B);
  check(same(await all(p), [A, B]), "a chat that was searched for takes the unused one", await all(p));
  await search(p, C);
  check(same(await all(p), [A, B, C]) && (await tiles(p)).find((t) => t.here).what === C, "the next one a tile of its own", await all(p));
  await p.eval(`__mod('lib/alerts.ts').then((m) => m.openNews('${D}'))`);
  await sleep(500);
  check(same(await all(p), [A, B, C, D]) && (await tiles(p)).find((t) => t.here).what === D, "a notification that was pressed: likewise", await all(p));
  await p.eval(`Promise.all([__mod('lib/workspace.ts'), __mod('lib/store.ts')]).then(([w, s]) => { w.openBot(s.state.bots.at(-1).id); })`);
  await sleep(500);
  has = await all(p);
  check([A, B, C, D].every((id) => has.includes(id)), "a bot: nothing went for it", has);
  check(!p.errors.length, "no page errors (ways in)", p.errors);
  await p.close();

  // ── into the tile one looks at, on purpose ──
  for (const [name, w, h, dpr] of [["computer", 1440, 900, 0], ["tablet", 1316, 822, 2.25], ["phone", 412, 915, 2.625]]) {
    console.log(`— on purpose, ${name}`);
    p = await start(`On purpose ${name}`, w, h, dpr);
    await pick(p, A);
    await write(p, "half a sentence");
    await menu(p, B, "Open in selected tile");
    l = await tiles(p);
    check(only(l, B) && same(await all(p), [B]), "\"Open in selected tile\" in the row's menu: in the place of the one looked at", [l, await all(p)]);
    if (!p.touch) {
      check(/Draft/.test(await rowText(p, A)), "the one that gave way says in the list that something is begun there", await rowText(p, A));
      await search(p, C, CTRL);
      check(only(await tiles(p), C), "Ctrl+Enter in the search does the same", await tiles(p));
      await p.key("T", "KeyT", CTRL | SHIFT, 84);
      await sleep(400);
      check(only(await tiles(p), B), "\"Reopen closed tile\" brings back what stood there", await tiles(p));
    }
    await reopen(p);
    check(only(await tiles(p), A) && (await box(p)) === "half a sentence", "…with what was half written", [await tiles(p), await box(p)]);
    check(!p.errors.length, `no page errors (on purpose, ${name})`, p.errors);
    await p.close();
  }

  // ── side by side on purpose, however small ──
  console.log("— beside on purpose");
  p = await start("Beside", 1440, 900);
  for (const id of CHATS.slice(0, 4)) await pick(p, id);
  await pick(p, E, BESIDE);
  l = await tiles(p);
  check(l.length === 5 && l.find((t) => t.here).what === E, "Ctrl and a press: side by side, though there is little room", l);
  const [x, y] = await row(p, CHATS[5]);
  for (const type of ["mousePressed", "mouseReleased"]) await p.send("Input.dispatchMouseEvent", { type, x, y, button: "middle", clickCount: 1 });
  await sleep(500);
  l = await tiles(p);
  check(l.length === 6 && l.find((t) => t.here).what === CHATS[5], "the middle button: likewise", l);
  await p.key("Enter", "Enter", ALT, 13);
  await sleep(500);
  l = await tiles(p);
  check(l.length === 7 && l.find((t) => t.here).what === "new", "Alt+Enter: a new chat beside them", l);
  // One over all of them on purpose: what is pressed comes up the same way.
  await pick(p, A);
  await p.key("f", "KeyF", ALT, 70);
  await sleep(500);
  await pick(p, CHATS[6]);
  check(only(await tiles(p), CHATS[6]) && (await all(p)).length === 8, "one over the whole mosaic: the next one comes up like it, the others stay", [await tiles(p), await all(p)]);
  check(!p.errors.length, "no page errors (beside)", p.errors);
  await p.close();

  // ── words half written stay with their chat ──
  console.log("— words");
  p = await start("Words", 1536, 864);
  await pick(p, A);
  await write(p, "Dear council,");
  await p.click(".pane.focused .head-close");
  await sleep(500);
  check(only(await tiles(p), "new") && (await box(p)) === "" && /Draft/.test(await rowText(p, A)), "(a chat closed with X: a start page stands there, the list says \"Draft\")", [await tiles(p), await box(p), await rowText(p, A)]);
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
  await pick(p, A);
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
  check(!p.errors.length, "no page errors (words)", p.errors);
  await p.close();
  finish();
});
