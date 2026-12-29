// A tile closed by mistake comes back (Ctrl+Shift+T, Alt+Shift+W, "Reopen closed tile" in the palette): in the same
// place, as big as it was, with what was being written in it, several one after the other. So does the chat whose tile
// another one took with Ctrl+Enter in the palette. What is gone for good (a deleted chat) is passed over.
import { check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => { ${js} })`);
const CTRL = 2, ALT = 1, SHIFT = 8;
const reopen = async (p) => { await p.key("T", "KeyT", CTRL | SHIFT, 84); await sleep(450); };
const close = async (p) => { await p.key("w", "KeyW", ALT, 87); await sleep(350); };
/** Every tile on the screen: which one, what it shows and where it stands. */
const layout = (p) => p.eval(`__mod('lib/workspace.ts').then((m) => Object.fromEntries([...document.querySelectorAll('.workspace [data-pane-id]')].filter((e) => m.workspace.order().includes(e.dataset.paneId)).map((e) => {
  const r = e.getBoundingClientRect(), c = m.workspace.panes[e.dataset.paneId].content;
  return [e.dataset.paneId, [c.sessionId ?? c.noteId ?? c.type, Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)].join(' ')];
})))`);
const same = (a, b) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
const inBox = (p) => p.eval(`__mod('lib/workspace.ts').then((m) => { const e = document.activeElement; return e?.matches('.composer textarea') && e.closest('[data-pane-id]').dataset.paneId === m.workspace.focused() ? e.value : null; })`);
const inPalette = async (p, words) => {
  await p.key("k", "KeyK", CTRL, 75);
  await p.waitFor(`document.activeElement?.closest('.palette')`);
  await p.type(words);
  await sleep(350);
};
const CHATS = ["ses_7d3a91e5c4b2", "ses_5a3e8f10c2d9", "ses_2b7e91c04d5a", "ses_91d0c3e7a8b2"];

run(async () => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const probe = await wsClient("probe");
  const p = await device();
  await p.viewport(1600, 1000);
  await signIn(p, "Desktop");
  await sleep(400);
  await inPalette(p, "Reopen");
  check(!(await p.eval(`document.querySelector('.palette').textContent.includes('Reopen closed tile')`)), "nothing was closed: nothing is offered");
  await p.key("Escape", "Escape", 0, 27);
  await sleep(200);

  console.log("— four chats, their own sizes");
  await ws(p, `m.openSession('${CHATS[0]}', { pane: m.workspace.focused() }); ${CHATS.slice(1).map((id) => `m.openSession('${id}', { beside: true });`).join(" ")}`);
  await sleep(900);
  await ws(p, `for (const d of ['left', 'left', 'up']) m.resizeFocused(d);`);
  await ws(p, `m.focusPane(m.paneShowing('${CHATS[2]}')); for (const d of ['up', 'right', 'right']) m.resizeFocused(d);`);
  await sleep(500);
  const before = await layout(p);
  check(Object.keys(before).length === 4 && new Set(Object.values(before).map((r) => r.split(" ")[3])).size > 1, "(four tiles, not all alike)", before);
  await p.type("half written");
  await sleep(100);
  const id = await ws(p, `return m.workspace.focused()`);
  await ws(p, `m.setComposerAttachments(m.draftIdentity('${id}'), [{ id: 'a1', kind: 'file', name: 'list.txt', mime: 'text/plain', data: 'aGVsbG8=', size: 5 }])`);
  await close(p);
  check(!(id in (await layout(p))) && Object.keys(await layout(p)).length === 3, "Alt+W closes one");
  await mock("/__mock/mosaics/touch");
  await sleep(500);
  await reopen(p);
  let now = await layout(p);
  check(same(now, before), "Ctrl+Shift+T brings it back: the same place and size", [before, now]);
  check((await inBox(p)) === "half written", "…with what was half written, and the cursor behind it", await inBox(p));
  check(await p.eval(`document.querySelector('[data-pane-id="${id}"] .composer').textContent.includes('list.txt')`), "…and the file that was to go with it");
  // (A change goes to the server a moment later, as every change of a mosaic does.)
  let shared;
  for (let i = 0; i < 30 && !JSON.stringify(shared ?? "").includes(CHATS[2]); i++) await sleep(100), (shared = (await probe.rpc("get_mosaics")).result);
  check(JSON.stringify(shared).includes(CHATS[2]), "other devices have it back too", shared);

  console.log("— several");
  for (const at of [CHATS[1], CHATS[3], CHATS[0]]) {
    await ws(p, `m.focusPane(m.paneShowing('${at}'))`);
    await sleep(150);
    if (at === CHATS[3]) await p.click(`[data-pane-id="${await ws(p, `return m.workspace.focused()`)}"] .head-close`), await sleep(350);
    else await close(p);
  }
  check(Object.keys(await layout(p)).length === 1, "(three closed)");
  await reopen(p);
  await reopen(p);
  await p.key("W", "KeyW", ALT | SHIFT, 87);
  await sleep(500);
  now = await layout(p);
  check(same(now, before), "one after the other they come back to where they stood, with Alt+Shift+W too", [before, now]);

  console.log("— what changed meanwhile");
  await ws(p, `m.focusPane(m.paneShowing('${CHATS[3]}'))`);
  await sleep(150);
  const beside = await ws(p, `const tree = m.workspace.root(), id = m.workspace.focused(); let hit; (function go(n) { if (n.t === 'leaf') return; for (const [a, b] of [[n.a, n.b], [n.b, n.a]]) if (a.t === 'leaf' && a.pane === id) hit = { dir: n.dir, first: a === n.a, other: b.t === 'leaf' ? b.pane : null }; go(n.a); go(n.b); })(tree); return hit;`);
  await close(p);
  await ws(p, `m.openSession('ses_8c1f2a9d4e70', { pane: m.paneShowing('${CHATS[0]}'), zone: 'left' })`);
  await sleep(500);
  await reopen(p);
  const after = await ws(p, `const tree = m.workspace.root(), id = m.paneShowing('${CHATS[3]}'); let hit; (function go(n) { if (n.t === 'leaf') return; for (const [a, b] of [[n.a, n.b], [n.b, n.a]]) if (a.t === 'leaf' && a.pane === id) hit = { dir: n.dir, first: a === n.a, other: b.t === 'leaf' ? b.pane : null }; go(n.a); go(n.b); })(tree); return hit;`);
  check(beside && JSON.stringify(after) === JSON.stringify(beside), "with another tile there by now it stands beside the same one as before", [beside, after]);
  await ws(p, `m.focusPane(m.paneShowing('ses_8c1f2a9d4e70'))`);
  await sleep(150);
  await close(p);
  const kept = (await probe.rpc("create_session", { title: "Soon gone" })).result;
  await ws(p, `m.openSession('${kept.id}', { beside: true })`);
  await sleep(500);
  await close(p);
  await probe.rpc("delete_session", { session_id: kept.id });
  await sleep(300);
  await reopen(p);
  check(await ws(p, `return !!m.paneShowing('ses_8c1f2a9d4e70') && !m.paneShowing('${kept.id}')`), "a chat that was deleted since is passed over, the one before it comes");
  await close(p);

  console.log("— the palette, and another mosaic");
  await ws(p, `m.switchWorkspace(4)`);
  await sleep(300);
  await inPalette(p, "Reopen");
  const row = await p.eval(`document.querySelector('.palette-item.active')?.textContent ?? ''`);
  check(row.includes("Reopen closed tile") && /Shift/.test(row), "the palette has it, with its key", row);
  await p.key("Enter", "Enter", 0, 13);
  await sleep(600);
  check((await ws(p, `return m.workspace.active()`)) === 0 && (await ws(p, `return m.workspace.panes[m.workspace.focused()].content.sessionId`)) === "ses_8c1f2a9d4e70", "it comes back in the mosaic it was in, and that one is on the screen");
  await ws(p, `m.closePane()`);
  await ws(p, `m.newChat({ beside: true })`);
  await sleep(300);
  await close(p);
  await reopen(p);
  check(await ws(p, `return !!m.paneShowing('ses_8c1f2a9d4e70')`), "a new chat nobody wrote in isn't kept: the one before it comes");
  await reopen(p);
  check(Object.keys(await layout(p)).length === 5, "nothing left: nothing happens", await layout(p));

  console.log("— a chat another one took the place of");
  await ws(p, `m.focusPane(m.paneShowing('${CHATS[1]}'))`);
  await sleep(200);
  await p.type("not yet sent");
  const tile = await ws(p, `return m.workspace.focused()`);
  await inPalette(p, "Long transcript");
  await p.key("Enter", "Enter", CTRL, 13);
  await sleep(600);
  check((await ws(p, `return m.workspace.panes['${tile}'].content.sessionId`)) === "ses_e0b6d4a29c1f", "(Ctrl+Enter in the palette puts another chat into the tile)");
  await reopen(p);
  check((await ws(p, `return m.workspace.panes['${tile}'].content.sessionId`)) === CHATS[1] && (await inBox(p)) === "not yet sent", "the one before it is back in its tile, with its words", await inBox(p));

  console.log("— a terminal");
  await probe.rpc("set_terminal_settings", { settings: { access: "sandboxed", idle_minutes: 60 } });
  const term = await ws(p, `return m.openPane({ type: 'terminal', machine: null })`);
  await p.waitFor(`document.querySelector('.xterm-rows')?.textContent.includes('Welcome')`);
  const first = await ws(p, `return m.workspace.panes['${term}'].content.termId`);
  await p.click(`[data-pane-id="${term}"] .term-screen`);
  await close(p);
  check(!(await ws(p, `return !!m.workspace.panes['${term}']`)), "Alt+W closes it, typed into it");
  await reopen(p);
  await p.waitFor(`document.querySelector('.xterm-rows')?.textContent.includes('Welcome')`);
  await sleep(300);
  const second = await ws(p, `return JSON.parse(JSON.stringify(m.workspace.panes[m.workspace.focused()].content))`);
  check(second.type === "terminal" && second.machine === null && second.termId === first, "the same terminal comes back", [first, second]);

  probe.close();
  await finish([p]);
});
