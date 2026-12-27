// The first second of a page. The tiles stand as this device left them, before the part that drags them and keeps them
// the same on every device is there (lib/tileParts.ts, held back here as by a slow line). A drag that is faster waits
// for it: nothing is marked meanwhile, the tile is under the pointer once the part comes, and one that was let go before
// goes where it was let go. What another device changed joins what was changed here in that second, also after a start
// without a network.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => { ${js} })`);
const until = async (what, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(60)) {
    const v = await Promise.resolve(what()).catch(() => null);
    if (v) return v;
  }
  return null;
};
const CHATS = ["ses_2b7e91c04d5a", "ses_7a1c5e93b2d0", "ses_9e41b7d05c2a"], OTHER = "ses_4b7d2e9a0c15", FOURTH = "ses_6f2c0a9d3e18";
/** Where every tile stands, whatever moves it there. */
const TILES = `Object.fromEntries([...document.querySelectorAll('.pane')].filter((e) => e.getClientRects().length).map((e) => [e.dataset.paneId, [e.offsetLeft, e.offsetTop, e.offsetWidth, e.offsetHeight]]))`;
const tiles = (p) => p.eval(TILES);
const order = (p) => ws(p, `return m.workspace.order()`);
const shows = (p) => ws(p, `return m.workspace.order().map((id) => m.workspace.panes[id].content.sessionId)`);
const here = (p) => p.eval(`__mod('lib/dragState.ts').then((m) => !!m.tileParts.get())`);
const drag = (p) => p.eval(`({ marked: getSelection().toString(), on: document.documentElement.classList.contains('dragging-now'), lifted: document.querySelector('.pane.lifted')?.dataset.paneId ?? null, card: !!document.querySelector('.drag-card'), preview: !!document.querySelector('.drop-preview'), renames: !!document.querySelector('.pane-head input') })`);

/** Opens the page again with the part held back; what comes back lets it through. */
const again = async (p, open = () => p.send("Page.reload")) => {
  const held = [];
  const off = p.on("Fetch.requestPaused", (e) => held.push(e.requestId));
  await p.send("Fetch.enable", { patterns: [{ urlPattern: "*/src/lib/tileParts.ts*", requestStage: "Request" }] });
  await p.eval("window.__before = true");
  await open();
  await until(() => p.eval(`!window.__before && __mod('lib/workspace.ts').then((m) => m.workspace.order().length > 1 && m.workspace.order().every((id) => document.querySelector('[data-pane-id="' + id + '"] .pane-head')))`), 20000);
  await sleep(300);
  return async () => {
    await until(() => held.length);
    for (const requestId of held) await p.send("Fetch.continueRequest", { requestId });
    await p.send("Fetch.disable");
    off();
    check(await until(() => here(p)), "(the part is let through)");
  };
};
const carry = async (p, [x0, y0], [x1, y1], from = 0, to = 1) => {
  for (let i = 1; i <= 12; i++) {
    const at = from + ((to - from) * i) / 12;
    await p.move(x0 + (x1 - x0) * at, y0 + (y1 - y0) * at);
    await sleep(16);
  }
};
const head = async (p, id) => { const b = await p.box(`[data-pane-id="${id}"] .pane-head`); return [b.x + 120, b.cy]; };
const side = async (p, id, at = 0.88) => { const b = await p.box(`[data-pane-id="${id}"]`); return [b.x + b.w * at, b.cy]; };

run(async () => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const probe = await wsClient("Tablet");
  const p = await device();
  await p.viewport(1440, 900);
  await p.send("Page.addScriptToEvaluateOnNewDocument", { source: `window.__drawn = []; (function look() { const now = JSON.stringify(${TILES}); if (now !== '{}' && now !== __drawn.at(-1)) __drawn.push(now); requestAnimationFrame(look); })()` });
  await signIn(p, "Computer");
  await ws(p, `m.openSession('${CHATS[0]}', { pane: m.workspace.focused() }); m.openSession('${CHATS[1]}', { beside: true }); m.openSession('${CHATS[2]}', { beside: true })`);
  await sleep(700);
  // Arranged by hand, so that it is this device's own.
  const grip = await p.box(".divider");
  await p.down(grip.cx, grip.cy);
  for (let i = 1; i <= 6; i++) await p.move(grip.cx - i * 14, grip.cy + i * 8);
  await p.up(grip.cx - 84, grip.cy + 48);
  await sleep(1200);
  const left = await tiles(p);
  check(Object.keys(left).length === 3, "three tiles, one made larger by hand", left);

  console.log("— the first picture");
  let come = await again(p);
  check(!(await here(p)), "the page stands there, the part is still on its way");
  const drawn = await p.eval("__drawn");
  check(drawn.length === 1 && drawn[0] === JSON.stringify(left), "from its first picture on every tile stands where it was left", { left, drawn });

  console.log("— a drag that is faster");
  let ids = await order(p);
  const a = await head(p, ids[0]), b = await side(p, ids[2]);
  await p.down(...a);
  await carry(p, a, b, 0, 0.6);
  let d = await drag(p);
  check(!d.lifted && d.on && !d.marked, "it waits, and marks nothing on the way", d);
  await come();
  await until(() => p.eval(`!!document.querySelector('.pane.lifted')`));
  d = await drag(p);
  const under = await p.eval(`(() => { const r = document.querySelector('.pane.lifted')?.getBoundingClientRect(); return r && [r.left, r.top, r.right, r.bottom].map(Math.round); })()`);
  const at = [a[0] + (b[0] - a[0]) * 0.6, a[1] + (b[1] - a[1]) * 0.6];
  check(d.lifted === ids[0] && under && at[0] >= under[0] && at[0] <= under[2] && at[1] >= under[1] && at[1] <= under[3], "the part comes: the tile is under the pointer", { d, under, at });
  await carry(p, a, b, 0.6, 1);
  await until(() => p.eval(`!!document.querySelector('.drop-preview')`));
  await p.shot(`${SHOTS}/first-second-drag.png`);
  await p.up(...b);
  await sleep(700);
  check(JSON.stringify(await order(p)) === JSON.stringify([ids[1], ids[2], ids[0]]), "let go, it stands beside the other one", { ids, now: await order(p) });
  d = await drag(p);
  check(!d.on && !d.lifted && !d.renames, "…and the drag is over", d);

  await sleep(900);
  come = await again(p);
  ids = await order(p);
  const c = await head(p, ids[0]), e = await side(p, ids[2]);
  await p.down(...c);
  await carry(p, c, e);
  await p.up(...e);
  await sleep(200);
  d = await drag(p);
  check(JSON.stringify(await order(p)) === JSON.stringify(ids) && !d.on && !d.marked, "one that is let go before the part is there", d);
  await come();
  await until(async () => (await order(p))[2] === ids[0]);
  await sleep(500);
  d = await drag(p);
  check(JSON.stringify(await order(p)) === JSON.stringify([ids[1], ids[2], ids[0]]) && !d.on && !d.lifted && !d.renames, "…goes where it was let go", { ids, now: await order(p), d });

  await sleep(900);
  come = await again(p);
  ids = await order(p);
  const row = await p.eval(`(() => { const e = document.querySelector('.srow-chat:not(.shown) .srow-title'), r = e.getBoundingClientRect(); return [r.x + 20, r.y + r.height / 2]; })()`);
  const f = await side(p, ids[0], 0.1);
  await p.down(...row);
  await carry(p, row, f, 0, 0.7);
  d = await drag(p);
  check(d.on && !d.marked && !d.card, "a chat from the list waits the same way", d);
  await come();
  await until(() => p.eval(`!!document.querySelector('.drag-card')`));
  await carry(p, row, f, 0.7, 1);
  await sleep(120);
  await p.up(...f);
  await sleep(700);
  const now = await order(p);
  check(now.length === 4 && JSON.stringify(now.slice(1)) === JSON.stringify(ids), "…and opens where it is let go", { ids, now });

  await sleep(900);
  come = await again(p);
  ids = await order(p);
  const g = await head(p, ids[1]);
  await p.mouse(...g);
  await come();
  await sleep(300);
  d = await drag(p);
  check(JSON.stringify(await order(p)) === JSON.stringify(ids) && !d.on && !d.lifted && !d.card, "a press that goes nowhere stays a press", d);

  console.log("— what another device changed meanwhile");
  /** The server's tiles, by chat. */
  const shared = async () => (await probe.rpc("get_mosaics")).result.mosaics.flatMap((m) => m.tiles.map((t) => t.session_id));
  const elsewhere = async (change) => {
    const { version, mosaics } = (await probe.rpc("get_mosaics")).result;
    change(mosaics[0].tiles);
    await probe.rpc("save_mosaics", { layout: { version, mosaics } });
  };
  await p.goto("about:blank", 300);
  const gone = (await shared())[1];
  await elsewhere((t) => { t.splice(1, 1); t.push({ id: "p_elsewhere", session_id: OTHER }); });
  const saved = (list) => list.filter((s) => s !== gone);
  come = await again(p, () => p.goto(process.env.APP ?? "http://localhost:5191/", 100));
  const first = await shows(p);
  check(first.includes(gone) && !first.includes(OTHER) && !(await here(p)), "it starts as this device left it", first);
  // In that second a tile is closed here, and another chat opened.
  const mine = first.find((s) => s !== gone);
  await ws(p, `m.closePane(m.paneShowing('${mine}')); m.openSession('${FOURTH}', { beside: true })`);
  await come();
  await until(async () => (await shows(p)).includes(OTHER) && !(await shared()).includes(mine));
  const both = await shows(p), kept = await shared();
  check(!both.includes(gone) && both.includes(OTHER) && !both.includes(mine) && both.includes(FOURTH), "then it has the other's changes and its own", both);
  check(JSON.stringify([...kept].sort()) === JSON.stringify([...both].sort()), "…and so has the server", { both, kept, saved: saved(first) });

  console.log("— a start without a network");
  await sleep(900);
  const stood = await tiles(p);
  await p.goto("about:blank", 300);
  await elsewhere((t) => t.splice(t.findIndex((x) => x.session_id === OTHER), 1));
  await mock("/__mock/drop?hard=1&for=5000");
  await p.goto(process.env.APP ?? "http://localhost:5191/", 100);
  check(await until(() => p.eval(`!!document.querySelector('.connect-screen')`)), "it says that it can't reach the server");
  await until(() => p.eval(`document.querySelectorAll('.pane .pane-head').length >= 2`), 30000);
  const came = JSON.parse(await p.eval("__drawn[0]"));
  check(Object.keys(came).length === Object.keys(stood).length && Object.keys(stood).every((id) => String(came[id]) === String(stood[id])), "with the network the tiles stand as they were left", { stood, came });
  const back = await wsClient("Tablet again");
  check(await until(async () => !(await shows(p)).includes(OTHER)), "…and what the other device closed goes", await shows(p));
  await ws(p, `m.closePane(m.paneShowing('${FOURTH}'))`);
  check(await until(async () => !(await back.rpc("get_mosaics")).result.mosaics.some((m) => m.tiles.some((t) => t.session_id === FOURTH))), "…and what is closed here goes there");
  check(!p.errors.length, "no page errors", p.errors);
  await p.close();

  console.log("— a finger, on an open Fold");
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const q = await device();
  await q.viewport(884, 1104, true, 1, { screen: false });
  await signIn(q, "Fold");
  await ws(q, `m.openSession('${CHATS[0]}', { pane: m.workspace.focused() }); m.openSession('${CHATS[1]}', { beside: true }); m.focusPane(m.workspace.order()[0])`);
  await sleep(1500);
  come = await again(q);
  ids = await order(q);
  const finger = (type, ...at) => q.send("Input.dispatchTouchEvent", { type, touchPoints: at.map(([x, y]) => ({ x, y })) });
  const h = await head(q, ids[0]), to = await side(q, ids[1], 0.9);
  await finger("touchStart", h);
  await sleep(500);
  check(!(await drag(q)).lifted, "held before the part is there: not yet");
  await come();
  check(await until(async () => (await drag(q)).lifted === ids[0], 3000), "…and lifted as soon as it is");
  for (let i = 1; i <= 12; i++) {
    await finger("touchMove", [h[0] + ((to[0] - h[0]) * i) / 12, h[1] + ((to[1] - h[1]) * i) / 12]);
    await sleep(16);
  }
  await sleep(120);
  await finger("touchEnd");
  await sleep(700);
  check(JSON.stringify(await order(q)) === JSON.stringify([ids[1], ids[0]]), "it changes places", await order(q));
  // One that goes on at once turns the page, or nothing: it never lifts.
  come = await again(q);
  ids = await order(q);
  const k = await head(q, ids[0]);
  await finger("touchStart", k);
  for (let i = 1; i <= 6; i++) await finger("touchMove", [k[0] + i * 12, k[1]]);
  await come();
  await sleep(500);
  d = await drag(q);
  check(!d.lifted && !d.on, "a finger that goes on at once lifts nothing", d);
  await finger("touchEnd");
  check(!q.errors.length, "no page errors", q.errors);
  await q.close();

  console.log("— what the models are called, on a slow line");
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const s = await device();
  await s.viewport(1316, 822);
  // Everything the head and the last answer's line ever said, from the first picture on.
  await s.send("Page.addScriptToEvaluateOnNewDocument", { source: `window.__names = []; (function look() { const pane = document.querySelector('.pane.focused'), now = pane?.querySelector('.model-chip-name') && ['.model-chip-name', '.turn-foot.last .turn-meta'].map((q) => pane.querySelector(q)?.textContent ?? null); if (now) now.forEach((t, i) => { const all = __names[i] ??= []; if (t !== null && t !== all.at(-1)) all.push(t); }); requestAnimationFrame(look); })()` });
  await signIn(s, "Slow line");
  const known = `__mod('lib/store.ts').then((m) => m.state.providersLoaded)`;
  const called = async (open, shot) => {
    await ws(s, `return (${open}, 1)`);
    await s.waitFor(known);
    await sleep(900);
    await mock("/__mock/slow?back=30000");
    await s.eval("window.__before = true");
    await s.send("Page.reload");
    await s.waitFor("!window.__before && window.__names?.length", 30000);
    await s.shot(`${SHOTS}/first-second-names-${shot}.png`);
    await s.waitFor(known, 30000);
    await sleep(300);
    await mock("/__mock/slow");
    return s.eval("__names");
  };
  const chat = `m.openSession('${CHATS[0]}', { pane: m.workspace.focused() })`;
  let said = await called(chat, "chat");
  check(said[0].length === 1 && /^Claude \w+ \d/.test(said[0][0]) && said[1].length === 1 && said[1][0].startsWith(`${said[0][0]} · `), "an open chat: from the first picture on the name that stood there last time", said);
  said = await called(`m.newChat({ pane: m.workspace.focused() })`, "new");
  check(said[0].length === 1 && /^Claude \w+ \d/.test(said[0][0]), "a new chat: the model it will have", said);
  await s.eval(`localStorage.removeItem('tessera.models')`);
  said = await called(chat, "unknown");
  check(said[0].length === 2 && said[0][0] === "" && said[1].length === 2 && said[1][1] === `${said[0][1]} · ${said[1][0]}`, "one this device never knew: none until it is known", said);
  check(!s.errors.length, "no page errors", s.errors);
  await s.close();
  finish();
});
