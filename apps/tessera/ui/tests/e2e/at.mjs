// "@" in the message box: files of the chat's folder, notes, chats and bots in one list, the closest first. What is
// picked stands in the text by its name, as one piece, and what it is for goes with the message.
// Run: node tests/e2e/at.mjs (starts the servers).
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const ws = (p, body) => p.eval(`__mod('lib/workspace.ts').then(m => ${body})`);
const CHAT = "ses_7d3a91e5c4b2", ROOM = "ses_4b7d2e9a0c15", OTHER = "ses_2b7e91c04d5a";
const box = (p) => p.eval(`document.querySelector('.composer textarea').value`);
const list = (p) => p.eval(`[...document.querySelectorAll('.at-pop .at-item')].map((e) => e.getAttribute('aria-label'))`);
const open = (p) => p.waitFor(`document.querySelector('.at-pop .at-item')`, 4000).then(() => sleep(250));
const marks = (p) => p.eval(`[...document.querySelectorAll('.at-marks mark')].map((e) => e.textContent)`);
const clear = async (p) => { await p.eval(`(() => { const t = document.querySelector('.composer textarea'); t.focus(); t.select(); document.execCommand('delete'); return true; })()`); await sleep(150); };
const key = async (p, k, code = k, n = 0) => { await p.key(k, code, 0, n); await sleep(150); };
const enter = (p) => key(p, "Enter", "Enter", 13);
const said = (p, id = CHAT) => p.eval(`__mod('lib/store.ts').then(m => { const s = m.state.sessions['${id}'], e = [...s.entries].reverse().find((e) => e.kind === 'user' && !e.author); return e && JSON.parse(JSON.stringify(e.content.map((c) => c.text))); })`);
/** The last thing I said, once it is `text`: the agent may still be at work on what was said before. */
const last = async (p, text) => {
  for (let i = 0; i < 40; i++, await sleep(250)) {
    const got = await said(p);
    if (got?.[0] === text) return got;
  }
  return said(p);
};

run(async () => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const rpc = await wsClient("Writer");
  const save = async (title, content) => (await rpc.rpc("save_note", { id: null, title, content, base_version: null, session_id: null })).result;
  const shopping = await save("Shopping list", "- bulbs\n- twine");
  const store = await save("Storehouse keys", "They hang by the door.");
  const p = await device();
  await p.viewport(1440, 900);
  await signIn(p, "Desktop");
  await ws(p, `m.openSession('${CHAT}', { pane: m.workspace.focused() })`);
  await p.waitFor(`document.querySelector('.transcript [data-seq]')`);
  await p.click(".composer textarea");
  await sleep(500);

  console.log("— one list");
  await p.type("Look at @");
  await open(p);
  const all = await list(p);
  check(["File", "Note", "Chat", "Bot"].every((k) => all.some((t) => t.startsWith(k))) && all.length <= 8, "an @ alone offers some of each: files, notes, chats, bots", all);
  await p.type("shop");
  await sleep(400);
  check((await list(p))[0]?.startsWith("Note Shopping list"), "@shop: the note, first", await list(p));
  await clear(p);
  await p.type("Look at @stor");
  await open(p);
  const stor = await list(p);
  check(stor[0]?.startsWith("File store.rs") && stor.some((t) => t.startsWith("Note Storehouse keys")) && stor.some((t) => t.startsWith("Chat ")), "@stor: the file, the note and the chat with that word, in one list", stor);
  const row = await p.eval(`(() => { const r = document.querySelector('.at-item'), s = r.querySelector('.at-where'); return { h: r.offsetHeight, where: s.textContent, heads: document.querySelectorAll('.at-pop .menu-heading').length, sign: !!r.querySelector('.at-sign svg'), bold: [...r.querySelectorAll('mark')].map((m) => m.textContent).join('') }; })()`);
  check(row.sign && !row.heads && row.where === "…/core/src" && row.bold === "stor", "a row has its sign, its name with the letters that were typed, and where it is; no headings", row);
  await p.shot(`${SHOTS}/at-list.png`);

  console.log("— what is picked");
  await enter(p);
  check((await box(p)) === "Look at @crates/core/src/store.rs " && !(await list(p)).length, "Enter puts it into the text, and sends nothing", await box(p));
  check((await marks(p)).join() === "@crates/core/src/store.rs", "it stands out in the text", await marks(p));
  await p.type("and @Shopp");
  await open(p);
  await key(p, "Tab", "Tab", 9);
  await p.type("before @flaky");
  await open(p);
  check((await list(p))[0]?.startsWith("Chat Fix flaky"), "a word from within a chat's name finds it", await list(p));
  await enter(p);
  const words = await box(p);
  check(words === "Look at @crates/core/src/store.rs and @Shopping list before @Fix flaky websocket reconnect test ", "a note and a chat stand there by their names", words);
  const under = await p.eval(`(() => { const t = document.querySelector('.composer textarea'), m = document.querySelector('.at-marks'), a = getComputedStyle(t), b = getComputedStyle(m); return { same: ['fontFamily', 'fontSize', 'lineHeight', 'letterSpacing', 'paddingLeft', 'paddingTop'].every((k) => a[k] === b[k]), w: [t.clientWidth, m.clientWidth], h: [t.scrollHeight, m.scrollHeight], at: [t.getBoundingClientRect().left - m.getBoundingClientRect().left, t.getBoundingClientRect().top - m.getBoundingClientRect().top] }; })()`);
  check(under.same && under.w[0] === under.w[1] && under.h[0] === under.h[1] && !under.at[0] && !under.at[1], "…and what makes them stand out lies exactly under them", under);
  await p.shot(`${SHOTS}/at-picked.png`);
  await enter(p);
  await p.waitFor(`!document.querySelector('.composer textarea').value`);
  const sent = await last(p, words.trim());
  await sleep(300);
  check(sent?.[0] === words.trim() && sent[1] === `[Attached by name]\n@crates/core/src/store.rs: file /home/user/projects/tessera/crates/core/src/store.rs\n@Shopping list: note ${shopping.id}\n@Fix flaky websocket reconnect test: chat ${OTHER}` && sent.length === 2,
    "sent: the words as they were, and what each name is for", sent);
  const own = await p.eval(`(() => { const b = [...document.querySelectorAll('.msg-user .bubble')].pop(); return { text: b.textContent, names: [...b.querySelectorAll('.at-name')].map((e) => e.textContent), links: b.querySelectorAll('.at-link').length }; })()`);
  check(own.text === words.trim() && own.names.length === 3 && own.links === 2, "in the chat my words read as I wrote them, and the names stand out there too", own);
  await p.shot(`${SHOTS}/at-sent.png`);
  await p.eval(`document.querySelector('.msg-user:last-of-type .at-link, .msg-user .at-link').click()`);
  await p.waitFor(`__mod('lib/workspace.ts').then(m => Object.values(m.workspace.panes).some((x) => x.content.type === 'note' && x.content.noteId === '${shopping.id}'))`);
  check(true, "a press on the note's name opens the note");
  await ws(p, `(m.closePane(m.workspace.focused()), m.focusPane(m.paneShowing('${CHAT}')), true)`);
  await sleep(500);

  console.log("— one piece");
  await p.click(".composer textarea");
  await p.type("See @Storeh");
  await open(p);
  await enter(p);
  await key(p, "Backspace", "Backspace", 8);
  check((await box(p)) === "See @Storehouse keys", "Backspace takes the space behind it", await box(p));
  check(!(await list(p)).length, "…and the list stays away from a name that is whole");
  await key(p, "Backspace", "Backspace", 8);
  check((await box(p)) === "See ", "the next one takes the whole name", await box(p));
  await p.key("z", "KeyZ", 2, 90);
  await sleep(200);
  check(/@Storehouse keys/.test(await box(p)), "Ctrl+Z brings it back", await box(p));
  await clear(p);

  console.log("— out of the way");
  await p.type("write to me@example or @");
  await open(p);
  await key(p, "Escape", "Escape", 27);
  await p.type("cra");
  await sleep(400);
  check(!(await list(p)).length && (await box(p)).endsWith("@cra"), "Escape closes the list for this @", await list(p));
  await clear(p);
  await p.type("me@stor");
  await sleep(400);
  check(!(await list(p)).length, "an @ within a word is none");
  await clear(p);
  for (const part of ["@nothing", " like", " that", " anywhere"]) {
    await p.type(part);
    await sleep(250);
  }
  const { finds } = await mock("/__mock/finds", {});
  check(finds.includes("nothing") && !finds.some((q) => q.startsWith("nothing ")), "nothing fits: the server isn't asked again for more letters", finds.slice(-6));
  await enter(p);
  await sleep(300);
  const only = await last(p, "@nothing like that anywhere");
  check(!(await box(p)) && only?.join() === "@nothing like that anywhere", "words that fit nothing are only words: Enter sends them", only);
  await key(p, "ArrowUp", "ArrowUp", 38);
  await key(p, "ArrowUp", "ArrowUp", 38);
  check((await box(p)) === words.trim() && !(await list(p)).length && (await marks(p)).length === 3, "a message from before comes back with its names, without the list", await box(p));
  await clear(p);

  console.log("— it means the same after a restart");
  await p.type("Read @Storeh");
  await open(p);
  await enter(p);
  await p.type("again");
  await sleep(600);
  await p.reload();
  await p.waitFor(`document.querySelector('.composer textarea')?.value`);
  await p.click(".composer textarea");
  await sleep(600);
  check((await marks(p)).join() === "@Storehouse keys", "what waited in the box still has its name", await marks(p));
  await enter(p);
  const again = await last(p, "Read @Storehouse keys again");
  check(again?.[1] === `[Attached by name]\n@Storehouse keys: note ${store.id}`, "…and what it is for", again);

  console.log("— a server that is slow, or doesn't know files");
  await mock("/__mock/finds", { delay: 700 });
  await p.click(".composer textarea");
  await p.type("@sto");
  await sleep(350);
  const soon = await list(p);
  check(soon.length > 0 && !soon.some((t) => t.startsWith("File")), "what is here doesn't wait for the files", soon);
  await sleep(700);
  const late = await list(p);
  check(late.slice(0, soon.length).join() === soon.join() && late.some((t) => t.startsWith("File store.rs")), "…they come at the end: nothing one is about to press moves", late);
  await clear(p);
  await mock("/__mock/finds", { delay: "unknown" });
  await p.type("@storeh");
  await open(p);
  check((await list(p)).length === 1, "an older server: notes, chats and bots", await list(p));
  await clear(p);
  await mock("/__mock/finds", { delay: 0 });

  console.log("— a channel");
  await ws(p, `m.openSession('${ROOM}', { pane: m.workspace.focused() })`);
  await sleep(700);
  await p.click(".composer textarea");
  await p.type("@");
  await open(p);
  const members = await list(p);
  check(members.length > 1 && members.every((t) => t.startsWith("Bot")), "an @ alone in a channel is for its members", members);
  await enter(p);
  check(/^@[a-z0-9_-]+ $/.test(await box(p)), "…who are called by their handles", await box(p));
  await clear(p);

  console.log("— a private chat");
  await p.eval(`__mod('lib/actions.ts').then(m => { m.newPrivateChat(); return true; })`);
  await sleep(700);
  await p.eval(`(() => { const t = document.querySelector('.pane.focused .composer textarea'); t.focus(); return true; })()`);
  await p.type("@shop");
  await sleep(500);
  check(!(await list(p)).length, "nothing is offered where nothing can be opened", await list(p));

  console.log("— the cover screen");
  const c = await device();
  await c.viewport(344, 882, true, 3, { screen: false });
  await signIn(c, "Cover");
  await ws(c, `m.openSession('${CHAT}')`);
  await c.waitFor(`document.querySelector('.composer textarea') && document.querySelector('.transcript [data-seq]')`);
  await sleep(500);
  const tap = async (sel) => { const b = await c.box(sel); await c.tap(b.cx, b.cy); };
  await tap(".composer textarea");
  await sleep(300);
  await c.type("Take @stor");
  await open(c);
  const cover = await c.eval(`(() => { const pop = document.querySelector('.at-pop'), b = pop.getBoundingClientRect(); return { l: b.left, r: b.right, top: b.top, rows: [...pop.querySelectorAll('.at-item')].map((e) => { const t = e.querySelector('.at-title'); return [e.offsetHeight, e.scrollWidth <= e.clientWidth, t.scrollWidth <= t.clientWidth || t.clientWidth > 120]; }) }; })()`);
  check(cover.l >= 0 && cover.r <= 344 && cover.top > 48 && cover.rows.every(([h, fits, read]) => h >= 44 && fits && read), "every row can be read and hit with a finger", cover);
  await c.shot(`${SHOTS}/at-cover.png`);
  await tap(".at-item");
  await sleep(400);
  check((await box(c)) === "Take @crates/core/src/store.rs ", "a tap picks it", await box(c));
  check(await c.eval(`document.activeElement === document.querySelector('.composer textarea')`), "…and the keyboard stays");
  // A new chat with the keyboard up: little room, and a tall box.
  await clear(c);
  await ws(c, `(m.newChat({ pane: m.workspace.focused() }), true)`);
  await c.viewport(344, 460, true, 3, { screen: false });
  await sleep(700);
  await tap(".composer textarea");
  await c.type("@");
  await open(c);
  const low = await c.eval(`(() => { const r = document.querySelector('.at-pop .at-item').getBoundingClientRect(); return { rows: document.querySelectorAll('.at-pop .at-item').length, first: Math.round(r.top), head: Math.round(document.querySelector('.pane-head').getBoundingClientRect().bottom), list: Math.round(document.querySelector('.at-pop').clientHeight) }; })()`);
  check(low.rows >= 7 && low.first >= low.head && low.list > 130, "with the keyboard up the closest one is in view, not under the header", low);
  await c.shot(`${SHOTS}/at-low.png`);
  rpc.close();
  finish();
});
