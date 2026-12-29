// A phone has its own row of open chats: what is opened there is no tile on a computer, what is closed there stays on
// the computer, and what a computer opens doesn't come to the phone. (What is opened on a phone would soon be a wall of
// tiles on the laptop.) It is still a phone when it folds open, and one that shared its tiles before keeps what it had.
// With nine open, the one looked at the longest ago makes room for a tenth, on every device: nothing is refused, nothing
// is said, and Back or Ctrl+Shift+T returns the one that made room.
import { SHOTS, SPLIT, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then((m) => { ${js} })`);
/** What the tiles on screen show, in their order (chats by their id). */
const row = (p) => ws(p, `return m.workspace.order().map((id) => { const c = m.workspace.panes[id].content; return c.type === 'chat' ? c.sessionId ?? 'new' : c.type; })`);
const here = (p) => ws(p, `const c = m.workspace.panes[m.workspace.focused()]?.content; return c?.type === 'chat' ? c.sessionId ?? 'new' : c?.type`);
const open = async (p, ...ids) => {
  for (const id of ids) await ws(p, `m.openSession('${id}', { beside: true })`), await sleep(150);
  await sleep(500);
};
const close = async (p, id) => (await ws(p, `m.closePane(m.paneShowing('${id}'))`), await sleep(300));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** Where the tiles stand, by what they show. */
const places = (p) => p.eval(`__mod('lib/workspace.ts').then((m) => Object.fromEntries(m.workspace.order().map((id) => { const c = m.workspace.panes[id].content, r = document.querySelector('[data-pane-id="' + id + '"]').getBoundingClientRect(); return [c.sessionId ?? c.type, [r.x, r.y, r.width, r.height].map(Math.round).join(' ')]; })))`);
const toasts = (p) => p.eval(`[...document.querySelectorAll('.toast')].map((e) => e.innerText)`);

run(async () => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const probe = await wsClient("probe");
  const shared = async () => (await probe.rpc("get_mosaics")).result.mosaics.flatMap((m) => m.tiles.map((t) => t.session_id ?? (t.board_id ? "board" : "new")));
  const all = (await probe.rpc("list_sessions", { archived: false })).result.filter((s) => s.kind === "chat" && !s.private && !s.internal).map((s) => s.id);
  check(all.length >= 11, "(enough chats)", all.length);
  const [A, B, C, D, E, F] = all;

  const desk = await device();
  await desk.viewport(1440, 900);
  await signIn(desk, "Laptop");
  await ws(desk, `m.openSession('${A}', { pane: m.workspace.focused() })`);
  await open(desk, B, C);
  await sleep(1200);
  check(same((await shared()).sort(), [A, B, C].sort()), "(the laptop's three chats are shared)", await shared());
  const stood = await places(desk);

  console.log("— a day with the phone");
  const phone = await device();
  await phone.viewport(344, 882, true, 2);
  await signIn(phone, "Phone");
  await sleep(1500);
  check(same(await row(phone), ["new"]), "a phone starts with its own page, not with the laptop's tiles", await row(phone));
  await ws(phone, `m.openSession('${A}', { pane: m.workspace.focused() })`);
  await open(phone, D, E);
  await sleep(1500);
  check(same(await row(phone), [A, D, E]), "it opens three chats", await row(phone));
  check(same((await shared()).sort(), [A, B, C].sort()) && same(await places(desk), stood), "…and not one becomes a tile on the laptop", { shared: await shared(), desk: await places(desk) });
  await close(phone, A);
  await sleep(1500);
  check(same(await places(desk), stood) && (await shared()).includes(A), "a chat closed on the phone stays open on the laptop", await places(desk));
  await close(desk, C);
  await open(desk, F);
  await mock("/__mock/board", { session_id: A, kind: "markdown" });
  await sleep(1500);
  check(!(await row(desk)).includes(C) && (await row(desk)).includes("whiteboard") && same(await row(phone), [D, E]), "what the laptop closes and opens leaves the phone's row alone", { desk: await row(desk), phone: await row(phone) });
  await phone.reload(1500);
  await sleep(1000);
  check(same(await row(phone), [D, E]), "after a start the phone has its row again", await row(phone));
  const before = (await shared()).sort();
  await phone.viewport(768, 900, true, 2);
  await sleep(600);
  await open(phone, B);
  await phone.reload(1500);
  await sleep(1500);
  check((await ws(phone, `return m.workspace.mode()`)) === "dual" && same(await row(phone), [D, E, B]) && same((await shared()).sort(), before), "folded open it is still the same phone with its own row", { row: await row(phone), shared: await shared() });

  console.log("— it shared its tiles until this version");
  const old = await device();
  await old.viewport(344, 882, true, 2, SPLIT);
  await signIn(old, "Older phone");
  await sleep(1500);
  const had = await row(old);
  check(same([...had].sort(), (await row(desk)).sort()), "(it had the shared tiles)", had);
  await old.viewport(344, 882, true, 2);
  await old.reload(1500);
  await sleep(1000);
  check(same(await row(old), had), "it keeps the chats it had open", await row(old));
  await close(old, A);
  await open(old, D);
  await sleep(1500);
  check(same((await shared()).sort(), before) && (await row(desk)).includes(A) && !(await row(desk)).includes(D), "…and from here on they are its own", { shared: await shared(), desk: await row(desk) });
  await old.close();

  console.log("— the tenth");
  await phone.viewport(344, 882, true, 2);
  await sleep(500);
  const nine = [...new Set([...(await row(phone)), ...all])].slice(0, 9);
  await open(phone, ...nine.slice(3));
  await ws(phone, `m.focusPane(m.paneShowing('${nine[4]}'))`);
  await sleep(600);
  check((await row(phone)).length === 9 && (await here(phone)) === nine[4], "(nine chats open, one in their middle on the screen)", await row(phone));
  const stand = await row(phone);
  const pencil = await phone.box(".pane.focused .head-new");
  await phone.tap(pencil.cx, pencil.cy);
  await sleep(900);
  // (The first of the nine was looked at the longest ago.)
  const left = stand.filter((id) => id !== nine[0]);
  check((await here(phone)) === "new" && same(await row(phone), left.toSpliced(left.indexOf(nine[4]) + 1, 0, "new")), "the pencil makes a new chat right beside the one looked at, and the one looked at the longest ago makes room", { here: await here(phone), row: await row(phone), stand });
  const words = await phone.eval(`document.querySelector('.app').innerText + ' ' + [...document.querySelectorAll('.toast')].map((e) => e.innerText).join(' ')`);
  check(!(await toasts(phone)).length && !/mosaic|\btiles?\b/i.test(words), "…without a word about tiles or mosaics", { toasts: await toasts(phone), found: words.match(/.{0,30}(mosaic|\btiles?\b).{0,30}/i)?.[0] });
  await phone.eval(`history.back()`);
  await sleep(900);
  check((await here(phone)) === nine[4] && same(await row(phone), stand), "Back returns to the one looked at, and the one that made room is where it was", { here: await here(phone), row: await row(phone), stand });
  await phone.tap(pencil.cx, pencil.cy);
  await sleep(900);
  const box = await phone.box(".pane.focused .composer textarea");
  await phone.tap(box.cx, box.cy);
  await phone.type("A question of its own");
  check(await phone.eval(`__mod('lib/workspace.ts').then((m) => m.getDraft(m.workspace.focused()) === 'A question of its own' && ${JSON.stringify(nine)}.every((id) => !m.paneShowing(id) || !m.getDraft(m.paneShowing(id))))`), "…and what is typed next goes into the new one, not into the old one");
  await phone.shot(`${SHOTS}/own-row-tenth-phone.png`);
  await phone.eval(`document.activeElement.blur()`);
  await phone.eval(`history.back()`);
  await sleep(900);
  check((await here(phone)) === nine[4] && (await row(phone)).includes("new"), "Back leads to the one looked at then as well, and the new one stays with its words", { here: await here(phone), row: await row(phone) });
  // Any other thing that opens a tile does the same.
  await phone.eval(`__mod('lib/notes.ts').then(async (m) => { const s = await __mod('lib/store.ts'); m.openNote(Object.keys(s.state.notes)[0], { beside: true }); })`);
  await sleep(900);
  check((await here(phone)) === "note" && (await row(phone)).length === 9 && !(await toasts(phone)).length, "a note opens the same way", { row: await row(phone), toasts: await toasts(phone) });
  check(!phone.errors.length, "no page errors (phone)", phone.errors);
  await phone.close();

  // The laptop: the new one stands where that one stood, the others don't move, and it comes back.
  await ws(desk, `for (const id of m.workspace.order().slice(1)) m.closePane(id, false)`);
  const [first] = await row(desk);
  await open(desk, ...all.filter((x) => x !== first).slice(0, 8));
  await ws(desk, `m.focusPane(m.paneShowing('${all[3]}'))`);
  await sleep(700);
  const wall = await places(desk);
  check(Object.keys(wall).length === 9, "(nine on the laptop)", wall);
  await desk.key("Enter", "Enter", 1, 13); // Alt+Enter
  await sleep(900);
  const then = await places(desk);
  const moved = Object.keys(wall).filter((id) => id !== first && !same(wall[id], then[id]));
  check((await here(desk)) === "new" && !then[first] && then.chat === wall[first] && !moved.length && Object.keys(then).length === 9 && !(await toasts(desk)).length, "on the laptop the tenth stands where the one looked at the longest ago stood, and no other tile moves", { moved, toasts: await toasts(desk), here: await here(desk), first, wall, then });
  await desk.key("T", "KeyT", 2 | 8, 84);
  await sleep(900);
  check((await here(desk)) === first && same(await places(desk), wall), "Ctrl+Shift+T puts it back where it was, for the new chat nobody has used", { was: wall, is: await places(desk) });
  check(!desk.errors.length, "no page errors (laptop)", desk.errors);
  finish();
});
