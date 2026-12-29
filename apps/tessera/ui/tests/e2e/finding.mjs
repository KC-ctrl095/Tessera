// Finding a chat again: what a row says, tabs that stay in place, pinned chats, the archive, and
// one search for the sidebar and Ctrl+K. The calendar and the ranks of names: tests/chat-list.test.mjs.
import { SHOTS, check, device, finish, mock, run, sidebarPick, signIn, sleep, wsClient } from "./cdp.mjs";

const q = JSON.stringify;
const GARDEN = "ses_2b7e91c04d5a"; // any plain chat of the mock's
const SOME = "Nothing has all of these words. With some of them:";

run(async () => {
  for (const [shape, w, h, theme] of [["desktop", 1440, 900, "dark"], ["cover", 344, 882, "light"], ["open", 693, 769, "dark"]]) {
    console.log(`— ${shape} (${theme})`);
    const phone = shape !== "desktop";
    const side = phone ? ".drawer-layer.open .sidebar" : ".sidebar:not(.drawer)";
    await mock("/__mock/reset");
    await mock("/__mock/mosaics/reset");
    let ws = await wsClient(`Finding ${shape}`);
    const rpc = async (method, params) => { const r = await ws.rpc(method, params); if (r.error) throw new Error(`${method}: ${q(r.error)}`); return r.result; };
    /** A chat in which the person said `texts`. */
    const chat = async (title, ...texts) => {
      const { id } = await rpc("create_session", { title });
      for (const text of texts) {
        await rpc("send", { session_id: id, content: [{ type: "text", text }], attachments: [] });
        await rpc("abort", { session_id: id });
      }
      await rpc("update_session", { session_id: id, title });
      return id;
    };
    const p = await device();
    await p.viewport(w, h, phone, phone ? 2 : 1);
    await signIn(p, `Finding ${shape}`);
    await p.theme(theme);
    const store = (js) => p.eval(`__mod('lib/store.ts').then((m) => { ${js} })`);
    const drawer = async () => { if (phone) { await p.eval(`__mod('lib/ui.ts').then((m) => m.setDrawerOpen(true))`); await p.waitFor(`document.querySelector('${side} .srow')`); await sleep(350); } };
    const press = async (sel) => { await p.waitFor(`document.querySelector(${q(sel)})?.getClientRects().length`); const b = await p.box(sel); await (phone ? p.tap(b.cx, b.cy) : p.mouse(b.cx, b.cy)); await sleep(250); };
    const row = (title) => `(() => { const r = [...document.querySelectorAll('${side} .srow')].find((r) => r.querySelector('.srow-title')?.textContent === ${q(title)}); return r; })()`;
    const shot = (name) => p.shot(`${SHOTS}/finding-${shape}-${theme}-${name}.png`);
    const menu = () => p.eval(`[...document.querySelectorAll('.menu-pop .menu-item .menu-label')].map((e) => e.textContent)`);
    await drawer();

    // ── a row: its name, and more only where the name doesn't tell ──
    const twins = [await chat("Weekly review", "First one."), await chat("Weekly review", "Second one.")];
    await p.waitFor(`[...document.querySelectorAll('${side} .srow-title')].filter((e) => e.textContent === 'Weekly review').length === 2`);
    await store(`m.upsertSession({ ...m.state.sessions[${q(twins[1])}].info, updated_at: Date.now() - 3 * 3600000 })`);
    await sleep(300);
    const said = await p.eval(`[...document.querySelectorAll('${side} .srow')].map((r) => [r.querySelector('.srow-title').textContent, r.querySelector('.srow-meta')?.textContent ?? ''])`);
    const dated = said.filter(([t]) => t === "Weekly review");
    check(dated.length === 2 && dated.every(([, m]) => /\d/.test(m)) && dated[0][1] !== dated[1][1], `${shape}: two chats of the same name are told apart by when they were used`, dated);
    // (One that works or waits has its time beside its words.)
    const none = await p.eval(`[...document.querySelectorAll('${side} .srow')].filter((r) => !/\\S/.test((r.querySelector('.srow-meta')?.textContent ?? '') + (r.querySelector('.state-since')?.textContent ?? '')) && !r.querySelector('.tess')).map((r) => r.querySelector('.srow-title').textContent)`);
    check(!none.length, `${shape}: …and every other one at rest says when too`, none);

    // ── three places that stay where they are ──
    const centres = () => p.eval(`[...document.querySelectorAll('${side} .sb-tabs > .sb-tab')].map((t) => { const r = t.getBoundingClientRect(); return Math.round(r.x + r.width / 2); }).join()`);
    const places = new Set([await centres()]);
    const cut = [];
    for (const id of ["bots", "channels", "jobs", "notes", "chats"]) {
      await sidebarPick(p, id, phone);
      await sleep(120);
      places.add(await centres());
      const tight = await p.eval(`[...document.querySelectorAll('${side} .sb-tabs > .sb-tab')].filter((t) => { const l = t.querySelector('.sb-tab-label'), s = t.querySelector('.sb-tab-sign').getBoundingClientRect(); return l.scrollWidth > l.clientWidth + 1 || (s.width && s.left < Math.max(l.getBoundingClientRect().right, t.querySelector(':scope > .icon')?.getBoundingClientRect().right ?? 0)); }).map((t) => t.textContent)`);
      if (tight.length) cut.push([id, tight]);
    }

    // ── one sign for "waits for you", another for "failed" ──
    await rpc("send", { session_id: GARDEN, content: [{ type: "text", text: "delete the build cache please" }], delivery: "auto" });
    await p.waitFor(`document.querySelector('${side} .srow .sq-approval')`, 15000);
    await mock("/__mock/board", { session_id: twins[0], kind: "markdown", place: "none", ask: { prompt: "Which bed first?", input: { type: "confirm" } } });
    await p.waitFor(`${row("Weekly review")}?.querySelector('.sq-approval')`, 8000).catch(() => {});
    await store(`m.upsertSession({ ...m.state.sessions[${q(twins[1])}].info, status: 'error', updated_at: Date.now() - 4 * 3600000 })`);
    await sleep(200);
    places.add(await centres());
    // The list that is open says it in its rows: the tab of the chats has its sign while another one is.
    const own = await p.eval(`document.querySelectorAll('${side} .sb-tab[id$="-chats"] .sb-tab-sign .sq-approval').length`);
    await sidebarPick(p, "bots", phone);
    const beside = await p.eval(`document.querySelectorAll('${side} .sb-tab[id$="-chats"] .sb-tab-sign .sq-approval').length`);
    places.add(await centres());
    await sidebarPick(p, "chats", phone);
    check(!own && beside === 1, `${shape}: what waits has one sign in the list, and the tab has it while another list is open`, { own, beside });
    check(places.size === 1 && !cut.length, `${shape}: Chats, Bots and the third tab stay in place whichever is open and whatever signs they carry`, { places: [...places], cut });
    const signs = await p.eval(`(() => {
      const look = (e) => { const c = getComputedStyle(e), r = e.getBoundingClientRect(); return { round: r.width === r.height && r.width, cross: c.clipPath !== 'none', mark: c.backgroundImage !== 'none', colour: c.backgroundColor }; };
      const need = [...document.querySelectorAll('${side} .srow .sq-approval')].map(look), failed = [...document.querySelectorAll('${side} .srow .sq-error')].map(look);
      return { need, failed, other: document.querySelectorAll('${side} .srow :is(.sb-tab-dot, .srow-err)').length };
    })()`);
    check(signs.need.length === 2 && new Set(signs.need.map(q)).size === 1 && !signs.need[0].cross && !signs.need[0].mark && signs.failed.length === 1 && signs.failed[0].mark && !signs.failed[0].cross && !signs.other,
      `${shape}: an approval and a question have the same square, a failed chat a mark of its own`, signs);
    await shot("rows");
    await rpc("abort", { session_id: GARDEN });

    // ── an answer nobody has seen, and words that were never sent ──
    const weight = (title) => p.eval(`Number(getComputedStyle(${row(title)}.querySelector('.srow-title')).fontWeight)`);
    const quiet = await chat("Tomato seedlings", "How warm?");
    await p.waitFor(row("Tomato seedlings"));
    check(await weight("Tomato seedlings") < 600, `${shape}: a chat without news has a plain name`);
    await rpc("mock_inbox", { add: { title: "Tomato seedlings", body: "Done.", kind: "finished", source: "chat", session_id: quiet } });
    await sleep(400);
    check(await weight("Tomato seedlings") >= 600, `${shape}: a chat that finished while nobody looked has a bold name`, await weight("Tomato seedlings"));
    await p.eval(`${row("Tomato seedlings")}.querySelector('.srow-main').click()`);
    await p.waitFor(`document.querySelector('.pane.focused .composer textarea, .pane.focused .composer [contenteditable]')`);
    await sleep(600);
    await press(".pane.focused .composer textarea");
    await p.type("Remember the heat mat");
    await sleep(500);
    await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession(${q(GARDEN)}, { pane: m.workspace.focused() }))`);
    await drawer();
    await sleep(300);
    const left = await p.eval(`(() => { const r = ${row("Tomato seedlings")}; return { meta: r.querySelector('.srow-meta')?.textContent, label: r.querySelector('.srow-main').getAttribute('aria-label') }; })()`);
    check(await weight("Tomato seedlings") < 600, `${shape}: …until it was opened`);
    check(/^Draft( · \d+:\d\d [AP]M)?$/.test(left.meta) && /Draft/.test(left.label), `${shape}: a chat with a half-written message says Draft`, left);

    // ── one menu, and a rename that needs a name ──
    await p.eval(`${row("Tomato seedlings")}.querySelector('.srow-more').click()`);
    await sleep(250);
    const entries = await menu();
    check(entries.slice(1).join() === "Rename,Pin,Mute,Branch,Archive,Delete…", `${shape}: a chat's menu has the same entries in the same order everywhere`, entries);
    await p.clickText(".menu-pop .menu-item", "Rename");
    await p.waitFor(`document.querySelector('.modal input')`);
    await p.eval(`(() => { const i = document.querySelector('.modal input'); i.value = '  '; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    const off = await p.eval(`[...document.querySelectorAll('.modal button')].find((b) => /Rename/.test(b.textContent)).disabled`);
    await p.key("Enter", "Enter", 0, 13);
    await sleep(300);
    check(off && await p.eval(`!!document.querySelector('.modal input')`), `${shape}: an empty name can't be saved, the button is off`);
    await p.key("Escape", "Escape", 0, 27);
    await sleep(300);

    // ── pinned chats stay where they were put ──
    await drawer();
    const pins = () => p.eval(`[...document.querySelectorAll('${side} [data-pin] .srow-title')].map((e) => e.textContent)`);
    for (const id of twins) await rpc("update_session", { session_id: id, pinned: false });
    for (const s of (await rpc("list_sessions", { archived: false })).filter((s) => s.pinned)) await rpc("update_session", { session_id: s.id, pinned: false });
    for (const title of ["One", "Two", "Three"]) { await rpc("update_session", { session_id: await chat(title, "Hello."), pinned: true }); await sleep(20); }
    await sleep(400);
    check((await pins()).join() === "One,Two,Three", `${shape}: a newly pinned chat goes below the others`, await pins());
    const one = (await rpc("list_sessions", { archived: false })).find((s) => s.title === "One");
    await rpc("send", { session_id: one.id, content: [{ type: "text", text: "Again." }], attachments: [] });
    await rpc("abort", { session_id: one.id });
    await rpc("send", { session_id: (await rpc("list_sessions", { archived: false })).find((s) => s.title === "Three").id, content: [{ type: "text", text: "Again." }], attachments: [] });
    await sleep(400);
    check((await pins()).join() === "One,Two,Three", `${shape}: writing in one doesn't move it`, await pins());
    const at = async (title, part) => p.eval(`(() => { const r = ${row(title)}.getBoundingClientRect(); return { x: r.x + 60, y: r.y + r.height * ${part} }; })()`);
    const from = await at("Three", 0.5), to = await at("One", 0.25);
    if (phone) {
      // The finger's hold opens the menu; moving on with it closes the menu and takes the chat along.
      const touch = (type, x, y) => p.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
      await touch("touchStart", from.x, from.y);
      await sleep(620);
      const opened = await menu();
      for (let i = 1; i <= 8; i++) { await touch("touchMove", from.x, from.y + (to.y - from.y) * i / 8); await sleep(30); }
      await sleep(120);
      check(opened.includes("Unpin") && !(await menu()).length && await p.eval(`!!document.querySelector('${side} .srow.drop-before')`), `${shape}: holding opens the menu, moving on drags, and a line shows where it goes`, opened);
      await shot("drag");
      await touch("touchEnd");
    } else {
      await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: from.x, y: from.y, button: "left", clickCount: 1 });
      for (let i = 1; i <= 8; i++) { await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: from.x, y: from.y + (to.y - from.y) * i / 8, button: "left", buttons: 1 }); await sleep(30); }
      await sleep(120);
      check(await p.eval(`!!document.querySelector('${side} .srow.drop-before')`), `${shape}: a line shows where a dragged chat goes`);
      await shot("drag");
      await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: to.x, y: to.y, button: "left", clickCount: 1 });
    }
    await sleep(500);
    const order = (await rpc("list_sessions", { archived: false })).filter((s) => s.pinned).sort((a, b) => a.pin_order - b.pin_order).map((s) => s.title);
    check((await pins()).join() === "Three,One,Two" && order.join() === "Three,One,Two", `${shape}: dropped above the first it is the first, on the server too`, { shown: await pins(), order });

    // ── the archive ──
    const lawn = await chat("When to scarify the lawn and which seed to buy afterwards", "The lawn is a verticutter job.");
    await chat("Seating plan for the wedding", "The verticutter stays at home. A verticutter is loud.", "Verticutter, again.");
    await rpc("update_session", { session_id: lawn, archived: true });
    await drawer();
    await press(`${side} .sb-more`);
    await p.waitFor(`document.querySelector('${side} .sb-more-menu .sb-archived')`);
    await press(`${side} .sb-archived`);
    await p.waitFor(`document.querySelector('.archived-view .archived-row')`);
    await sleep(350);
    const kept = await p.eval(`(() => {
      const r = [...document.querySelectorAll('.archived-row')].find((r) => r.textContent.includes('When to scarify')), t = r.querySelector('.archived-title');
      return { whole: t.scrollWidth <= t.clientWidth + 1 && t.scrollHeight <= t.clientHeight + 1, typing: document.activeElement.matches('input'),
        apart: [...document.querySelectorAll('.archived-row')].every((r) => { const b = r.querySelector('.archived-back').getBoundingClientRect(), t = r.querySelector('.archived-title').getBoundingClientRect(); return b.left >= t.right || b.top >= t.bottom; }) };
    })()`);
    check(kept.whole && kept.apart && kept.typing === !phone, `${shape}: archived names are there in full${phone ? ", and the keyboard stays down" : ""}`, kept);
    await shot("archive");
    await p.eval(`[...document.querySelectorAll('.archived-row')].find((r) => r.textContent.includes('When to scarify')).querySelector('.icon-btn.danger').click()`);
    await sleep(300);
    const question = await p.eval(`[...document.querySelectorAll('.modal')].at(-1).textContent`);
    check(/“When to scarify the lawn/.test(question) && !/Untitled/.test(question), `${shape}: the question before deleting names the chat`, question);
    await p.key("Escape", "Escape", 0, 27);
    await sleep(250);
    await p.key("Escape", "Escape", 0, 27);
    await sleep(300);

    // ── search everything ──
    await rpc("set_memory", { target: "personal", content: "Birthday is in March.\n§\nPrefers the verticutter from the neighbour." });
    await rpc("save_note", { title: "Shed", content: `# Shed\n\n${"Shelves and boxes. ".repeat(40)}\n\n- The **verticutter** hangs on the left.` });
    const type = (text) => p.eval(`(() => { const i = document.querySelector('${side} .sb-search input'); i.focus(); i.value = ${q(text)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    const find = async (text) => {
      await type(text);
      await sleep(300);
      await p.waitFor(`!document.querySelector('${side} :is(.sb-search .tess, .nrow-loading)')`, 6000);
      await sleep(200);
      return p.eval(`Object.fromEntries([...document.querySelectorAll('${side} [data-group]')].map((g) => [g.dataset.group, [...g.querySelectorAll('li')].map((l) => ({
        title: l.querySelector('.srow-title, .hit-title')?.textContent, more: l.querySelector('.srow-meta, .hit-when')?.textContent ?? '', text: l.querySelector('.hit-snippet, .nrow-preview')?.textContent ?? '',
        bold: [...l.querySelectorAll('mark')].map((m) => m.textContent.toLowerCase()) }))]))`);
    };
    await drawer();
    let got = await find("verticutter");
    check(got.messages?.length === 2 && got.messages.every((h) => h.bold.length && !/[«»]/.test(h.text) && /\d/.test(h.more)), `${shape}: every chat where it was said is there once, with its date and the word in bold`, got.messages);
    check(got.messages?.some((h) => /^2× · /.test(h.more)) && got.messages.some((h) => /^Archived · /.test(h.more) && h.title.startsWith("When to scarify")), `${shape}: a counter where it was said more than once, "Archived" where it is`, got.messages?.map((h) => h.more));
    check(got.notes?.length === 1 && got.notes[0].text === "The verticutter hangs on the left." && got.notes[0].bold[0] === "verticutter", `${shape}: a note is found by a line far down, shown in plain words`, got.notes);
    check(got.remembered?.length === 1 && got.remembered[0].title === "Prefers the verticutter from the neighbour." && got.remembered[0].text === "Personal", `${shape}: something remembered is found, with where it is kept`, got.remembered);
    const groups = Object.keys(got);
    check(groups.at(-1) === "messages", `${shape}: what was said comes after everything that has a name`, groups);
    await shot("search");
    got = await find("scarify");
    check(got.chats?.length === 1 && /Archived/.test(got.chats[0].more) && got.chats[0].bold.join() === "scarify", `${shape}: an archived chat is found by its name and says so`, got.chats);
    await p.eval(`document.querySelector('${side} [data-group="chats"] .srow-more').click()`);
    await sleep(250);
    check((await menu()).includes("Restore") && !(await menu()).includes("Archive"), `${shape}: its menu offers to restore it`, await menu());
    await p.key("Escape", "Escape", 0, 27);
    await drawer();
    got = await find("appearance");
    check(got.settings?.[0]?.title === "Appearance", `${shape}: a page of Settings is found by its name`, got.settings);
    got = await find("zzqx vvkj");
    check(!Object.keys(got).length && await p.eval(`document.querySelector('${side} .sb-scroll .sb-empty').textContent === 'Nothing matches “zzqx vvkj”.'`), `${shape}: nothing found is one line`);

    // ── no answer isn't "nothing found" ──
    await mock("/__mock/search-pace", { ms: 1500 });
    await type("verticutter");
    await sleep(900);
    await mock("/__mock/drop");
    await mock("/__mock/search-pace", {});
    ws = await wsClient(`Finding ${shape}`);
    const back = await p.waitFor(`document.querySelectorAll('${side} [data-group="messages"] li').length === 2`, 9000).then(() => true, () => false);
    check(back, `${shape}: an answer that was lost with the connection is asked for once more, by itself`, await p.eval(`document.querySelector('${side} .sb-scroll').innerText.slice(0, 200)`));
    await mock("/__mock/search-pace", { fail: true });
    const UNREAD = "The messages couldn't be searched just now.", under = () => p.eval(`document.querySelector('${side} .sb-scroll .sb-empty')?.textContent ?? ''`);
    got = await find("verticutter zzqx");
    check(!Object.keys(got).length && await under() === UNREAD, `${shape}: where the server can't look, it doesn't say that nothing matches`, { got, under: await under() });
    got = await find("scarify");
    check(got.chats?.length === 1 && await under() === UNREAD, `${shape}: …and what a name found stands above that`, { got, under: await under() });
    await shot("unread");
    await mock("/__mock/search-pace", {});
    got = await find("scarify the lawn");
    check(got.chats?.length === 1 && !(await under()), `${shape}: the next search is a normal one again`, { got, under: await under() });

    // ── some of the words, another spelling, a file's own name ──
    await chat("Shed roof", "The roof leaks, so it is urgent.", "Something for the soil. The Rüstzeug hangs there.");
    await chat("Kuerbissuppe", "Im Keller.");
    await rpc("mock_share", { session_id: lawn, name: "lawn-prices-2026.csv", text: "seed,price", source: "upload" });
    await rpc("save_note", { title: "Loft", content: "# Loft\n\nBehind the boxes and the old lamp under the blanket is the **dethatcher** now." });
    const heading = () => p.eval(`(() => { const g = document.querySelector('${side} [data-group="messages"]'), h = g?.querySelector('.sb-sub'); return h && { says: h.textContent, whole: h.scrollWidth <= h.clientWidth + 1 && h.scrollHeight <= h.clientHeight + 1 && h.getBoundingClientRect().bottom <= g.querySelector('li').getBoundingClientRect().top + 1 }; })()`);
    got = await find("verticutter zzqx");
    let over = await heading();
    check(Object.keys(got).join() === "messages" && got.messages.length === 2 && over.says === SOME && over.whole, `${shape}: where nothing has all the words, what has some of them stands under a heading that says so`, { over, got });
    await shot("some");
    got = await find("so zzqx");
    check(got.messages?.some((h) => h.title === "Shed roof" && h.text === "The roof leaks, so it is urgent.") && got.messages.every((h) => h.bold.length && h.bold.every((b) => b === "so")), `${shape}: …a short word only where it is one, not "something" or "soil"`, got.messages);
    got = await find("roof soil");
    over = await heading();
    check(over?.says === "Messages" && got.messages.map((h) => h.title).join() === "Shed roof", `${shape}: a chat that has all the words, though no message has, is found alone`, { over, got });
    for (const [typed, group, title, word] of [["ruestzeug", "messages", "Shed roof", "rüstzeug"], ["Kürbis", "chats", "Kuerbissuppe", "kuerbis"], ["Rustzeug soil", "messages", "Shed roof", "soil,rüstzeug"]]) {
      got = await find(typed);
      check(got[group]?.find((h) => h.title === title)?.bold.join() === word, `${shape}: "${typed}" finds it however it is written, and marks it`, got);
    }
    got = await find("lawn-prices");
    check(got.files?.length === 1 && got.files[0].title === "lawn-prices-2026.csv" && got.files[0].text === "Here is the file" && got.files[0].bold.length === 1, `${shape}: a file is found by its name and shows it, with what was written with it`, got);
    got = await find("dethatcher");
    const there = await p.eval(`(() => { const t = document.querySelector('${side} [data-group="notes"] mark')?.getBoundingClientRect(), row = document.querySelector('${side} [data-group="notes"] :is(.hit-snippet, .nrow-preview)')?.getBoundingClientRect(); return !!t && t.right <= row.right + 1 && t.bottom <= row.bottom + 1; })()`);
    check(got.notes?.[0].title === "Loft" && there, `${shape}: a note shows the words that were looked for, not the line up to them`, got.notes);
    await shot("note");
    // The largest text: the sentence has the lines it needs, and a note's day stands at one of the row's edges.
    const size = async (px) => { await p.eval(`__mod('lib/prefs.ts').then((m) => m.setPrefs('fontSize', ${px}))`); await sleep(300); };
    await size(22);
    const day = await p.eval(`(() => { const at = (s) => document.querySelector('${side} [data-group="notes"] ' + s).getBoundingClientRect(), d = at('.nrow-time'), line = at('.hit-snippet'); return [d.left - line.left, line.right - d.right].map(Math.round); })()`);
    check(day.some((d) => Math.abs(d) <= 2), `${shape}, largest text: the day of a note stands at the row's edge`, day);
    await shot("note-largest");
    await find("verticutter zzqx");
    over = await heading();
    check(over?.says === SOME && over.whole, `${shape}, largest text: the heading is there in full above the first of them`, over);
    await shot("some-largest");
    await size(14);
    got = await find("neighbour");
    await press(`${side} [data-group="remembered"] .hit`);
    await p.waitFor(`document.activeElement?.id === 'kept-personal-1'`, 8000).catch(() => {});
    check(await p.eval(`document.activeElement?.id === 'kept-personal-1' && document.activeElement.textContent.includes('neighbour')`), `${shape}: it opens at that entry, where it can be changed`, await p.eval(`document.activeElement?.outerHTML.slice(0, 200)`));
    await shot("remembered");
    await p.key("Escape", "Escape", 0, 27);
    await sleep(300);
    if (shape === "cover") {
      // Back leads to the list it was opened from, with what was found.
      check(await p.waitFor(`document.querySelector('${side} [data-group="remembered"] .hit')?.checkVisibility()`, 4000).then(() => true, () => false), `${shape}: back from it the results are there again`);
      // The page can be there before the dialog's own first frame.
      await p.eval(`(() => { const next = window.__frame = window.requestAnimationFrame; window.requestAnimationFrame = (f) => next(() => setTimeout(() => f(performance.now()), 900)); })()`);
      await press(`${side} [data-group="remembered"] .hit`);
      await p.waitFor(`document.getElementById('kept-personal-1')`, 8000).catch(() => {});
      await sleep(2000);
      const early = await p.eval(`document.activeElement?.id || document.activeElement?.textContent.slice(0, 40)`);
      await p.eval(`window.requestAnimationFrame = window.__frame`);
      check(early === "kept-personal-1", `${shape}: …and the dialog's first frame doesn't take the focus to its title`, early);
      await p.key("Escape", "Escape", 0, 27);
      await sleep(300);
    }

    if (!phone) {
      await p.eval(`(() => { const i = document.querySelector('${side} .sb-search input'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      // ── Ctrl+K: the same search, a command that was named first ──
      await chat("Setting up the greenhouse settings", "Where do the settings go?");
      const palette = async (text) => {
        if (!(await p.eval(`!!document.querySelector('.palette')`))) { await p.key("k", "KeyK", 2, 75); await p.waitFor(`document.querySelector('.palette input')`); }
        await p.eval(`(() => { const i = document.querySelector('.palette input'); i.value = ${q(text)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
        await sleep(300);
        await p.waitFor(`!document.querySelector('.palette input ~ .tess')`, 6000);
        await sleep(200);
        return p.eval(`[...document.querySelectorAll('.palette-group')].map((g) => ({ title: g.querySelector('.menu-heading').textContent, rows: [...g.querySelectorAll('.palette-item')].map((r) => ({ name: r.querySelector('.palette-label, .hit-title').textContent, sub: r.querySelector('.palette-sub, .hit-when')?.textContent ?? '', text: r.querySelector('.hit-snippet')?.textContent ?? '', bold: r.querySelectorAll('mark').length })) }))`);
      };
      let k = await palette("settings");
      check(k[0]?.title === "Commands" && k[0].rows[0].name === "Settings" && k.some((g) => g.title === "Chats" && g.rows[0].name === "Setting up the greenhouse settings"), "Ctrl+K: a command whose name was typed comes before a chat", k.map((g) => [g.title, g.rows[0].name]));
      await p.key("Enter", "Enter", 0, 13);
      await p.waitFor(`document.querySelector('.settings-layout')`, 8000).catch(() => {});
      check(await p.eval(`!!document.querySelector('.settings-layout')`), "…so “settings” and Enter opens Settings");
      await p.key("Escape", "Escape", 0, 27);
      await sleep(300);
      k = await palette("verticutter");
      const messages = k.at(-1);
      check(messages.title === "Messages" && messages.rows.length === 2 && messages.rows.every((r) => r.bold && r.text && !/[«»]/.test(r.text) && /\d/.test(r.sub)), "Ctrl+K: messages say which chat, when, and the sentence with the word in bold", messages);
      await shot("palette");
      k = await palette("verticutter zzqx");
      check(k.length === 1 && k[0].title === SOME && k[0].rows.length === 2, "Ctrl+K: some of the words under the same heading", k);
      k = await palette("ruestzeug");
      check(k.find((g) => g.title === "Messages")?.rows.some((r) => r.name === "Shed roof" && r.bold === 1), "Ctrl+K: the other spelling counts there too", k);
      k = await palette("lawn-prices");
      check(k.some((g) => g.rows.some((r) => r.name === "lawn-prices-2026.csv" && r.text === "Here is the file")), "Ctrl+K: a file by its name", k);
      const line = () => p.eval(`document.querySelector('.palette-list .empty-state')?.textContent ?? ''`);
      await palette("");
      await mock("/__mock/search-pace", { ms: 1200 });
      const going = palette("zzqx vvkj");
      await sleep(900);
      const meanwhile = await line();
      await going;
      check(meanwhile === "Searching…" && await line() === "No results", "Ctrl+K: while it looks it doesn't say yet that there is nothing", [meanwhile, await line()]);
      await shot("palette-nothing");
      await mock("/__mock/search-pace", { fail: true });
      await palette("zzqx");
      check(await line() === UNREAD, "Ctrl+K: where the server can't look, it says so", await line());
      await mock("/__mock/search-pace", {});
      k = await palette("greenhouse");
      check(k[0].title === "Chats" && !k.some((g) => g.rows.some((r) => !/greenhouse/i.test(r.name + r.text))), "Ctrl+K: letters scattered through other names don't count while a name holds the word", k);
      k = await palette("vrtcttr");
      check(!k.some((g) => g.rows.some((r) => /Messages/.test(g.title))), "Ctrl+K: nothing was said like that", k.map((g) => g.title));
      k = await palette("> new");
      check(k.length === 1 && k[0].title === "Commands" && k[0].rows.length > 3, "Ctrl+K: after > only commands", k.map((g) => [g.title, g.rows.length]));
      k = await palette("@");
      const edges = await p.eval(`[...new Set([...document.querySelectorAll('.palette-label')].map((e) => Math.round(e.getBoundingClientRect().left * 2) / 2))]`);
      k = await palette("new");
      const same = await p.eval(`[...new Set([...document.querySelectorAll('.palette-label')].map((e) => Math.round(e.getBoundingClientRect().left * 2) / 2))]`);
      check(edges.length === 1 && same.join() === edges.join(), "Ctrl+K: names beside a bot's picture and beside a sign start on one line", { edges, same });
      await p.key("Escape", "Escape", 0, 27);
      await sleep(250);

      // ── the sidebar's width ──
      const width = () => p.eval(`document.querySelector('${side}').offsetWidth`);
      const toEdge = async () => {
        await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 100, y: 400 });
        await p.waitFor(`document.querySelector('${side} .sb-edge')`);
        return p.box(`${side} .sb-edge`);
      };
      const edge = await toEdge();
      await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: edge.cx, y: 400, button: "left", clickCount: 1 });
      for (const x of [40, 90, 120]) await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: edge.cx + x, y: 400, button: "left", buttons: 1 });
      await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: edge.cx + 120, y: 400, button: "left", clickCount: 1 });
      await sleep(600);
      const wide = await width();
      await p.reload(1200);
      await p.waitFor(`document.querySelector('${side} .srow')`);
      check(wide === 380 && await width() === 380, "the sidebar's edge can be dragged, and it keeps that width after a reload", { wide, after: await width() });
      const now = await toEdge();
      for (const clickCount of [1, 2]) for (const type of ["mousePressed", "mouseReleased"]) await p.send("Input.dispatchMouseEvent", { type, x: now.cx, y: 400, button: "left", clickCount });
      await sleep(300);
      check(await width() === 260, "a double click gives the normal width back", await width());
    }

    // ── deleting a chat takes its panel along ──
    const gone = await chat("Short lived", "Bye.");
    await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession(${q(gone)}, { beside: true }))`);
    await sleep(500);
    const panels = () => p.eval(`__mod('lib/workspace.ts').then(({ workspace: w }) => Object.values(w.panes).map((x) => [w.orderOf(w.active()).indexOf(x.id), x.content.type, x.content.sessionId]))`);
    const had = await panels();
    await rpc("delete_session", { session_id: gone });
    await sleep(500);
    const has = await panels();
    check(had.some(([, , id]) => id === gone) && has.join(" ") === had.filter(([, , id]) => id !== gone).map(([, ...rest], i) => [i, ...rest]).join(" "), `${shape}: a deleted chat leaves no empty panel behind`, { had, has });
    check(!p.errors.length, `${shape}: no errors`, p.errors);
    ws.close();
    await p.close();
  }
  finish();
});
