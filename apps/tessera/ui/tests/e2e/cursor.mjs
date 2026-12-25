// One rule: the tile that becomes the active one has the cursor, whichever way the person came: the palette (the same
// tile, a new one), the sidebar, a branch, a tab, Alt and a key, a tile that closed. In a chat that is the message box
// (or, come with a key, the card that waits there), in a note its text, in a file what is read, in a terminal the
// terminal, in a new web view the address. Nothing takes it that happens by itself, a dialog gives it back to the tile
// one is in now, and under a finger nothing brings up the keyboard. What is typed with the cursor nowhere is not lost.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => { ${js} })`);
const draft = (p, id) => ws(p, `return m.getDraft(${JSON.stringify(id)})`);
const active = (p) => ws(p, `return m.workspace.focused()`);
const tiles = (p) => ws(p, `return m.workspace.order()`);
/** The active tile, the tile the cursor is in, and what of it. */
const cursor = (p) => p.eval(`__mod('lib/workspace.ts').then((m) => {
  const e = document.activeElement, pane = e?.closest('[data-pane-id]');
  const what = [['box', '.composer textarea'], ['title', '.note-title'], ['note', '.note-tile .cm-content'], ['file', '.file-tile .cm-content, .file-md'], ['address', '.wv-input'], ['page', '.wv-keys'],
    ['terminal', '.xterm-helper-textarea'], ['card', '.need-card'], ['chat', '.transcript'], ['search', '.sidebar input'], ['nowhere', 'body']].find(([, s]) => e?.matches(s))?.[0] ?? e?.outerHTML.slice(0, 80);
  return { what, there: !!pane && pane.dataset.paneId === m.workspace.focused() };
})`);
const CTRL = 2, ALT = 1;
const type = async (p, text) => { for (const ch of text) await p.key(ch, ch === " " ? "Space" : `Key${ch.toUpperCase()}`); };
const palette = async (p, words, mods = 0) => {
  await p.key("k", "KeyK", CTRL, 75);
  await p.waitFor(`document.activeElement?.closest('.palette')`);
  await p.type(words);
  await p.waitFor(`document.querySelector('.palette-item.active')?.textContent.toLowerCase().includes(${JSON.stringify(words.toLowerCase())})`);
  await p.key("Enter", "Enter", mods, 13);
  await p.waitFor(`!document.querySelector('.palette')`);
  await sleep(350);
};
const seen = async (p, what, why) => {
  await p.waitFor(`document.activeElement !== document.body`, 1500).catch(() => {});
  await sleep(60);
  const at = await cursor(p);
  check(at.there && at.what === what, why, at);
};

run(async () => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const probe = await wsClient("probe");
  const p = await device();
  await p.viewport(1440, 900);
  await signIn(p, "Desktop");
  await sleep(400);

  console.log("— opening the app, and the palette");
  await seen(p, "box", "the app opens with the cursor in the active tile");
  await ws(p, `m.openSession('ses_7d3a91e5c4b2', { pane: m.workspace.focused() })`);
  await sleep(700);
  const A = await active(p);
  await palette(p, "websocket", CTRL);
  const B = await active(p);
  check(B !== A && (await tiles(p)).length === 2, "Ctrl+Enter opens it in a new tile", await tiles(p));
  await seen(p, "box", "…whose message box has the cursor");
  await type(p, "to the new one");
  check((await draft(p, B)) === "to the new one" && !(await draft(p, A)), "…so what is typed is for that chat, not for the one before", [await draft(p, A), await draft(p, B)]);
  await palette(p, "RFC 9110");
  check((await active(p)) === B, "Enter opens it in the same tile");
  await seen(p, "box", "…with the cursor in its box");
  await type(p, "same");
  check((await draft(p, B)) === "same", "…and what is typed stands there", await draft(p, B));
  await palette(p, "healthz");
  check((await active(p)) === A, "one that is open already is gone to");
  await seen(p, "box", "…with the cursor");

  console.log("— the sidebar, a branch, tabs");
  await p.clickText(".sidebar .nav-item, .sidebar .session-item, .sidebar button", "Summarize RFC 9110");
  await sleep(300);
  check((await active(p)) === B, "a chat pressed in the sidebar is the active tile");
  await seen(p, "box", "…and has the cursor");
  await p.clickText(".sidebar .nav-item, .sidebar .session-item, .sidebar button", "Plan Android foldable");
  await sleep(700);
  await seen(p, "box", "so does one that wasn't open");
  await type(p, "x");
  const C = await active(p);
  check((await draft(p, C)).endsWith("x"), "…and the letters stand in its box", await draft(p, C));
  await p.eval(`__mod('lib/actions.ts').then(m => m.forkAndOpen('ses_7d3a91e5c4b2'))`);
  await sleep(700);
  await seen(p, "box", "a branch has the cursor");
  const layout = await ws(p, `const k = m.workspace.layoutKind(); m.setLayoutKind('monocle'); return k`);
  await sleep(300);
  await p.click(`.ws-tab:first-child .ws-tab-main`);
  await sleep(250);
  await seen(p, "box", "a tab that is pressed has it");
  await ws(p, `m.setLayoutKind(${JSON.stringify(layout)})`);

  console.log("— notes, files, terminals, web views");
  for (const id of await tiles(p)) if (id !== A) await ws(p, `m.closePane('${id}')`);
  await sleep(300);
  await seen(p, "box", "a tile that closes hands it to the next one");
  const note = (await probe.rpc("save_note", { id: null, title: "Packing list", content: "Tent\n\nStove", base_version: null, session_id: null })).result;
  await sleep(200);
  await p.eval(`__mod('lib/notes.ts').then(m => m.openNote('${note.id}'))`);
  await p.waitFor(`document.querySelector('.note-tile .cm-content')`);
  await sleep(300);
  await seen(p, "note", "a note that opens has the cursor in its text");
  await p.key("ArrowLeft", "ArrowLeft", ALT, 37);
  await seen(p, "box", "Alt and an arrow go to the chat beside it");
  await p.key("ArrowRight", "ArrowRight", ALT, 39);
  await seen(p, "note", "…and back into the text of the note");
  await type(p, "ab");
  check((await p.eval(`document.querySelector('.note-tile .cm-content').textContent`)).startsWith("abTent"), "…where the letters stand", await p.eval(`document.querySelector('.note-tile .cm-content').textContent`));
  await p.eval(`__mod('lib/noteView.ts').then(m => m.setReadOnly('${note.id}', true))`);
  await p.key("ArrowLeft", "ArrowLeft", ALT, 37);
  await p.key("ArrowRight", "ArrowRight", ALT, 39);
  await sleep(100);
  check(await p.eval(`!!document.activeElement.closest('.note-tile .cm-editor')`), "a locked one can be scrolled with the keys", await cursor(p));
  await p.eval(`__mod('lib/noteView.ts').then(m => m.setReadOnly('${note.id}', false))`);
  await ws(p, `m.closePane()`);
  for (const [name, text] of [["build.log", Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n")], ["README.md", "# Read me\n\nIt works."]]) {
    await p.eval(`__mod('lib/fileOpen.ts').then(m => m.openFileTile({ name: ${JSON.stringify(name)}, text: ${JSON.stringify(text)} }))`);
    await p.waitFor(`document.querySelector('.file-tile .cm-content, .file-tile .file-md .md')`);
    await sleep(250);
    await seen(p, "file", `a file that opens has it (${name})`);
    await p.key("ArrowLeft", "ArrowLeft", ALT, 37);
    await p.key("ArrowRight", "ArrowRight", ALT, 39);
    await seen(p, "file", "…and so when one comes back to it with the keys");
    await ws(p, `m.closePane()`);
    await sleep(150);
  }
  await p.eval(`__mod('lib/spawn.ts').then(m => { m.spawnTile('url'); })`);
  await sleep(700);
  await seen(p, "address", "a new web view is ready for its address");
  await p.key("ArrowLeft", "ArrowLeft", ALT, 37);
  await seen(p, "box", "Alt and an arrow leave it");
  await p.key("ArrowRight", "ArrowRight", ALT, 39);
  await seen(p, "address", "…and come back to it");
  await ws(p, `m.closePane()`);

  console.log("— what gives it back, and what doesn't take it");
  await p.key("/", "Slash", ALT, 191);
  await p.waitFor(`document.querySelector('.cheatsheet .cheat-group')`);
  await sleep(300);
  const sheet = await p.eval(`(() => { const at = (s) => [...new Set([...document.querySelectorAll('.cheatsheet ' + s)].map((e) => Math.round(e.getBoundingClientRect().left)))], caps = [...document.querySelectorAll('.cheatsheet kbd')]; return { keys: at('dt'), does: at('dd'), ring: getComputedStyle(document.querySelector('.modal')).outlineStyle, odd: caps.filter((k) => /\\w \\w/.test(k.textContent) || k.getBoundingClientRect().height > 24).map((k) => k.textContent), says: /In a terminal/.test(document.querySelector('.cheatsheet').textContent) }; })()`);
  check(sheet.keys.length === 2 && sheet.does.length === 2 && sheet.ring === "none" && !sheet.odd.length && sheet.says, "the shortcuts: two halves, one edge for the keys and one for what they do, one key to a cap, no ring around the window, and what is different in a terminal", sheet);
  await p.shot(`${SHOTS}/cursor-shortcuts.png`);
  await p.key("Escape", "Escape", 0, 27);
  await sleep(200);
  await seen(p, "box", "a dialog that closes gives it back");
  await p.key("n", "KeyN", CTRL, 78);
  await sleep(500);
  await seen(p, "box", "a new chat has it");
  // It took the first chat's place: that one back, and beside it the one that goes.
  await ws(p, `m.openSession('ses_7d3a91e5c4b2', { pane: '${A}' }); m.openSession('ses_2b7e91c04d5a', { beside: true })`);
  await sleep(500);
  await p.click(".sidebar input");
  await p.type("pla");
  await probe.rpc("delete_session", { session_id: "ses_2b7e91c04d5a" });
  await sleep(500);
  check((await tiles(p)).length === 1 && (await cursor(p)).what === "search", "a chat deleted on another device closes its tile, and the search one is typing in keeps the cursor", [await tiles(p), await cursor(p)]);
  await p.eval(`(() => { const i = document.querySelector('.sidebar input'); i.value = ''; i.dispatchEvent(new InputEvent('input', { bubbles: true })); i.blur(); })()`);

  console.log("— nothing typed is lost");
  await ws(p, `m.openSession('ses_5a3e8f10c2d9', { beside: true })`);
  await sleep(500);
  const E = await active(p);
  const a = await p.box(`[data-pane-id="${A}"] .transcript`);
  for (const x of [a.cx, a.cx + 3]) await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y: a.cy });
  await sleep(100);
  await p.key("ArrowRight", "ArrowRight", ALT, 39);
  await p.eval(`document.activeElement.blur()`);
  await type(p, "q");
  check((await active(p)) === E && (await draft(p, E)).endsWith("q") && !(await draft(p, A)).endsWith("q"), "come with a key, the letters go to the active tile, not to the one the mouse rests on", [await active(p), await draft(p, A), await draft(p, E)]);
  await p.eval(`document.activeElement.blur()`);
  await p.key("Shift", "ShiftLeft", 0, 16);
  await seen(p, "box", "with the cursor nowhere any key brings it back");
  // (Where the tile under the mouse isn't the active one by itself.)
  await p.eval(`__mod('lib/prefs.ts').then(m => m.setPrefs('focusFollowsMouse', false))`);
  await p.click(`[data-pane-id="${A}"] .transcript`);
  await sleep(100);
  await seen(p, "box", "pressing into another chat goes there, with the cursor in its box");
  await p.eval(`__mod('lib/prefs.ts').then(m => m.setPrefs('focusFollowsMouse', true))`);
  await p.click(`[data-pane-id="${A}"] .transcript`);
  await sleep(100);
  await seen(p, "chat", "pressing into the text one reads leaves it there, for the arrow keys");
  await p.key("ArrowLeft", "ArrowLeft", ALT, 37);

  console.log("— the page keys, from the message box");
  await ws(p, `m.openSession('ses_e0b6d4a29c1f', { pane: '${A}' })`);
  await p.waitFor(`document.querySelector('[data-pane-id="${A}"] .transcript')?.scrollHeight > 2000`);
  await sleep(500);
  await seen(p, "box", "the cursor is in the box");
  const top = () => p.eval(`document.querySelector('[data-pane-id="${A}"] .transcript').scrollTop`);
  const end = await top();
  await p.key("PageUp", "PageUp", 0, 33);
  await sleep(500);
  const up = await top();
  check(up < end - 300 && (await cursor(p)).what === "box", "Page Up scrolls the chat, the cursor stays", [end, up]);
  await sleep(600);
  check(Math.abs((await top()) - up) < 4, "…and it stays there", await top());
  await p.key("PageDown", "PageDown", 0, 34);
  await sleep(500);
  check((await top()) > up + 200, "Page Down comes back", await top());

  console.log("— a card that waits");
  const s = (await probe.rpc("create_session", { title: "Clean up" })).result;
  await probe.rpc("send", { session_id: s.id, content: [{ type: "text", text: "delete the old previews please" }] });
  await p.waitFor(`__mod('lib/store.ts').then(m => m.state.sessions['${s.id}']?.info.status === 'awaiting_approval')`, 12000).catch(() => {});
  if (await p.eval(`__mod('lib/store.ts').then(m => m.state.sessions['${s.id}']?.info.status === 'awaiting_approval')`)) {
    await palette(p, "Clean up");
    await sleep(500);
    await seen(p, "card", "come with a key, the card has it: its keys work");
    await ws(p, `m.focusPane(m.workspace.order().find((x) => x !== m.workspace.focused()))`);
    await p.clickText(".sidebar .nav-item, .sidebar .session-item, .sidebar button", "Clean up");
    await sleep(400);
    await seen(p, "box", "come with the mouse, the next letter is for the message box, never an answer");
  } else check(false, "the chat waits for a yes");

  console.log("— a tablet");
  await mock("/__mock/mosaics/reset");
  const t = await device();
  await t.viewport(1316, 822, true, 2, { screen: false });
  await signIn(t, "Tablet");
  await sleep(500);
  check((await cursor(t)).what === "nowhere", "under a finger nothing takes the cursor by itself", await cursor(t));
  await ws(t, `m.openSession('ses_7d3a91e5c4b2', { pane: m.workspace.focused() })`);
  await sleep(400);
  await ws(t, `m.openSession('ses_5a3e8f10c2d9', { beside: true })`);
  await sleep(600);
  check((await cursor(t)).what === "nowhere", "…nor does a chat that opens", await cursor(t));
  await type(t, "hi");
  check((await draft(t, await active(t))) === "hi", "typed on a keyboard, the letters still find the active chat", await draft(t, await active(t)));
  await t.key("ArrowLeft", "ArrowLeft", ALT, 37);
  await seen(t, "box", "Alt and an arrow come from a keyboard: the cursor goes along");

  probe.close();
  await finish([p, t]);
});
