// Content lives where content is: scheduled tasks are made with New → More → Scheduled
// task and edited from the sidebar's Scheduled tab (a view of their own, full screen on phones),
// with Run now, Pause and Delete in each row's ⋯ menu; archived chats are a list of their own,
// opened from the word at the top of the chats; bot templates are only in New bot, whose first view is
// short (a template, a name, then "More settings"). Desktop and the folded phone, light and dark.
import { SHOTS, check, choose, device, finish, formFields, menuPick, mock, openMore, run, sidebarPick, signIn, sleep, wsClient } from "./cdp.mjs";

const store = (p, js) => p.eval(`__mod('lib/store.ts').then(m => { ${js} })`);
const ui = (p, js) => p.eval(`__mod('lib/ui.ts').then(m => { ${js} })`);
const fill = (p, sel, v) =>
  p.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.focus(); Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value').set.call(e, ${JSON.stringify(v)}); e.dispatchEvent(new Event('input', { bubbles: true })); })()`);
const vis = (p, sel) =>
  p.eval(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((e) => { const r = e.getBoundingClientRect(); return r.width && r.left >= 0 && r.right <= innerWidth + 1; }); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, r: r.right, b: r.bottom, cx: r.x + r.width / 2, cy: r.y + r.height / 2 }; })()`);

run(async () => {
  for (const theme of ["dark", "light"]) {
    console.log(`— desktop (${theme})`);
    await mock("/__mock/reset");
    await mock("/__mock/mosaics/reset");
    const c = await wsClient(`homes ${theme}`);
    const jobs = async () => (await c.rpc("list_jobs")).result;
    const p = await device();
    await p.viewport(1440, 900);
    await signIn(p, `Homes desktop ${theme}`);
    await p.theme(theme);
    await sleep(600);
    // More still offers Scheduled before the first task.
    for (const j of await jobs()) await c.rpc("delete_job", { id: j.id });
    await sleep(600);
    await sidebarPick(p, "jobs");
    await p.waitFor(`document.querySelector('.sidebar .sb-none')?.textContent.includes('A scheduled task does something by itself')`);
    check(await p.eval(`!document.querySelector('.sidebar .srow')`), "Scheduled opens to an empty list before the first task");
    await sidebarPick(p, "chats");

    // New → More → Scheduled task: the editor, a view of its own.
    await p.click(".topbar .tb-new-more");
    await sleep(250);
    await menuPick(p, "Scheduled task");
    await p.waitFor(`document.querySelector('.job-editor-view h2')`, 8000);
    check((await p.eval(`document.querySelector('.job-editor-view h2').textContent`)) === "New scheduled task", "New → More → Scheduled task opens its editor");
    const first = await formFields(p);
    check(first.join() === "Remind me to,When", "…with two things to say for a reminder", first);
    await p.shot(`${SHOTS}/homes-job-new-desktop-${theme}.png`);
    await p.clickText(".form-kind button", "AI task");
    const task = await formFields(p);
    check(task.join() === "Name,What should it do?,When", "…and three for an AI task", task);
    await openMore(p);
    const labels = await formFields(p);
    check(labels.includes("What should it do?") && labels.includes("Folder") && labels.includes("When should it ask you?") && !labels.includes("Prompt") && !labels.includes("Working directory"), "…in plain words, the rest under More", labels);
    await fill(p, ".job-editor-view input.input:not(.mono)", "Morning news");
    await fill(p, ".job-editor-view textarea", "Tell me the three biggest stories this morning.");
    await p.click(".job-editor-view button[type=submit]");
    await p.waitFor(`!document.querySelector('.job-editor-view')`, 6000).catch(() => {});
    await sleep(600);
    const made = (await jobs()).find((j) => j.name === "Morning news");
    check(!!made, "saving makes it on the server", made?.name);

    // The Scheduled tab: a tap edits; ⋯ has the rest.
    await sidebarPick(p, "jobs");
    await p.waitFor(`document.querySelector('.sidebar .srow-title')?.textContent === 'Morning news'`);
    await p.clickText(".sidebar .srow-main", "Morning news");
    await p.waitFor(`document.querySelector('.job-editor-view h2')`, 8000);
    check((await p.eval(`document.querySelector('.job-editor-view h2').textContent`)) === "Edit scheduled task", "a task in the Scheduled tab opens its editor");
    await p.key("Escape");
    await sleep(400);
    check(!(await p.eval(`!!document.querySelector('.job-editor-view')`)), "…Escape closes it");
    const row = await p.eval(`(() => { const r = [...document.querySelectorAll('.sidebar .srow')].find((x) => x.textContent.includes('Morning news')); const b = r.querySelector('.srow-more').getBoundingClientRect(); return { cx: b.x + b.width / 2, cy: b.y + b.height / 2 }; })()`);
    await p.mouse(row.cx, row.cy);
    await sleep(300);
    const items = await p.eval(`[...document.querySelectorAll('.menu-pop .menu-item .menu-label')].map((e) => e.textContent)`);
    check(["Edit…", "Run now", "Pause future runs", "Delete…"].every((x) => items.includes(x)), "its ⋯ menu offers edit, run once, pause future runs, and delete", items);
    await p.clickText(".menu-pop .menu-item", "Pause future runs");
    await sleep(600);
    check((await jobs()).find((j) => j.name === "Morning news")?.enabled === false, "Pause pauses it on the server");
    await p.shot(`${SHOTS}/homes-jobs-tab-desktop-${theme}.png`, { x: 0, y: 0, width: 270, height: 400 });

    // Archived chats: the last row of More opens a list of their own.
    await p.click(`.sidebar:not(.drawer) .sb-tab[id$="-chats"]`);
    await p.click(".sidebar .sb-more");
    await p.waitFor(`document.querySelector('.sidebar .sb-more-menu .sb-archived')`, 8000).catch(() => {});
    check(await p.eval(`(() => { const r = document.querySelector('.sidebar .sb-more-menu .sb-archived').getBoundingClientRect(); return document.querySelector('.sidebar .sb-scroll').scrollTop === 0 && r.top > 0 && r.bottom < innerHeight; })()`), "it is there without scrolling, however long the list");
    await p.click(".sidebar .sb-archived");
    await p.waitFor(`document.querySelector('.archived-view .archived-row')`, 8000).catch(() => {});
    const arch = await p.eval(`(() => { const v = document.querySelector('.archived-view'); return v && { title: v.querySelector('.modal-title, h2')?.textContent ?? '', rows: v.querySelectorAll('.archived-row').length, settings: !!document.querySelector('.settings-layout') }; })()`);
    check(!!arch && arch.rows > 0 && !arch.settings && /Archived chats/.test(arch.title), "it opens their list (not Settings)", arch);
    await p.shot(`${SHOTS}/homes-archived-desktop-${theme}.png`);
    // Restored it leaves the list, and the same spot pressed again right away never reaches the next chat.
    const kept = async () => ({
      rows: await p.eval(`[...document.querySelectorAll('.archived-view .archived-row')].map((r) => r.querySelector('.archived-title').textContent + ' ' + r.querySelector('.archived-back').textContent.trim())`),
      put: (await c.rpc("list_sessions", { archived: true })).result.map((s) => s.title),
    });
    const before = await kept();
    const spot = await p.eval(`(() => { const r = document.querySelector('.archived-view .archived-back').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    await p.mouse(spot.x, spot.y);
    await sleep(200);
    await p.mouse(spot.x, spot.y);
    await sleep(600);
    const once = await kept();
    check(once.put.length === before.put.length - 1 && once.rows.join() === before.rows.slice(1).join(),
      "Restore pressed twice puts that one chat back: it leaves the archive, the next one stays", { before, once });
    await p.clickText(".toast .btn", "Undo");
    await sleep(500);
    const undone = await kept();
    check(undone.put.sort().join() === before.put.sort().join() && undone.rows.sort().join() === before.rows.sort().join(), "…and Undo puts it away again", { before, undone });
    await p.key("Escape");
    await sleep(300);
    // The palette goes there too.
    await p.key("k", "KeyK", 2, 75);
    await p.waitFor(`document.querySelector('.palette input')`, 6000);
    await p.type("Archived chats");
    await sleep(300);
    await p.key("Enter", "Enter", 0, 13);
    await p.waitFor(`document.querySelector('.archived-view')`, 6000).catch(() => {});
    check(await p.eval(`!!document.querySelector('.archived-view') && !document.querySelector('.settings-layout')`), "the palette's “Archived chats” opens the same list");
    await p.key("Escape");
    await sleep(300);

    // An archived chat that waits for you is told like any other, also on a device that comes later.
    {
      const chat = (await c.rpc("mock_session", { title: "Put away", entries: [{ kind: "user", text: "Hello" }, { kind: "assistant", text: "Hello." }] })).result.id;
      await c.rpc("send", { session_id: chat, content: [{ type: "text", text: "delete the old previews please" }], attachments: [], delivery: "auto" });
      const waits = async () => (await c.rpc("list_sessions", { archived: true })).result.concat((await c.rpc("list_sessions", { archived: false })).result).find((s) => s.id === chat)?.now?.needs?.length;
      for (let i = 0; i < 80 && !(await waits()); i++) await sleep(100);
      await c.rpc("update_session", { session_id: chat, archived: true });
      await p.reload(500);
      await p.waitFor(`document.querySelector('.sidebar .sb-tab')`, 8000);
      const told = await p.waitFor(`__mod('lib/store.ts').then((m) => m.allNeeds().some((i) => i.id === ${JSON.stringify(chat)}))`, 5000).then(() => true, () => false);
      const badge = await p.eval(`document.querySelector('.sidebar:not(.drawer) .sb-tab[id$="-chats"]').getAttribute('aria-label') + ' | ' + document.querySelector('.sidebar:not(.drawer) .sb-tab[id$="-chats"]').textContent`);
      check(told, "an archived chat that waits for you counts like any other", { waits: await waits(), badge });
    }

    // Deleting a bot says what becomes of its schedules, and their list says it afterwards.
    {
      const bot = (await c.rpc("list_bots", {})).result.find((b) => b.id), jobs = (await c.rpc("list_jobs", {})).result;
      for (const j of jobs.filter((j) => j.bot_id === bot.id)) await c.rpc("delete_job", { id: j.id });
      await c.rpc("save_job", { job: { ...jobs[0], id: "", name: "Price watch", bot_id: bot.id, enabled: true } });
      await sleep(400);
      await p.eval(`__mod('lib/botActions.ts').then((m) => __mod('lib/store.ts').then((s) => { m.deleteBot(s.state.bots.find((b) => b.id === ${JSON.stringify(bot.id)})); }))`);
      await p.waitFor(`document.querySelector('.dialog-actions')`, 4000);
      const words = await p.eval(`[...document.querySelectorAll('.modal')].at(-1).innerText`);
      check(words.includes(`Delete ${bot.name}?`) && words.includes("Its schedule “Price watch” is paused until you choose who runs it."), "deleting a bot says what becomes of its schedule", words);
      await p.shot(`${SHOTS}/homes-delete-bot-${theme}.png`);
      await sleep(300);
      await p.clickText(".dialog-actions button", "Delete bot");
      await p.click(`.sidebar:not(.drawer) .sb-more`);
      await p.waitFor(`document.querySelector('.sb-more-menu .sb-tab[id$="-jobs"]')`, 4000);
      await p.click(`.sb-more-menu .sb-tab[id$="-jobs"]`);
      const row = `[...document.querySelectorAll('.sidebar:not(.drawer) .srow')].find((r) => r.innerText.includes('Price watch'))`;
      await p.waitFor(`${row}?.textContent.includes('Its bot is gone')`, 4000).catch(() => {});
      const said = await p.eval(`${row}?.textContent`), now = (await c.rpc("list_jobs", {})).result.find((j) => j.name === "Price watch");
      check(/Its bot is gone/.test(said ?? "") && now?.enabled === false, "in the list its schedule stands still and says why", { said, enabled: now?.enabled });
      // Who runs it is chosen there, and then it runs again.
      await p.mouse(...(await p.eval(`(() => { const r = ${row}.getBoundingClientRect(); return [r.x + 80, r.y + r.height / 2]; })()`)));
      await p.waitFor(`document.querySelector('.job-editor-view #task-run-as, .job-editor-view [aria-label^="Run as"]')`, 4000).catch(() => {});
      await p.shot(`${SHOTS}/homes-bot-gone-${theme}.png`);
      await choose(p, "Run as", "Tessera");
      await p.waitFor(`document.querySelector('.job-editor-view .job-next-runs')?.innerText.startsWith('Next: ')`, 4000).catch(() => {});
      const next = await p.eval(`document.querySelector('.job-editor-view .job-next-runs')?.innerText`);
      await p.clickText(".job-editor-view .form-foot button", "Save");
      await sleep(600);
      const again = (await c.rpc("list_jobs", {})).result.find((j) => j.name === "Price watch");
      check(/^Next: /.test(next ?? "") && again?.enabled && !again.bot_id, "somebody else chosen, it runs again", { next, enabled: again?.enabled, bot: again?.bot_id });
    }

    // Bot templates only in New bot.
    await p.click(`.sidebar:not(.drawer) .sb-tab[id$="-bots"]`);
    await sleep(300);
    check(!(await p.eval(`!!document.querySelector('.sidebar .sb-tpls, .sidebar .sb-tpl')`)), "the Bots tab lists bots, no templates");
    await p.click(".topbar .tb-new-more");
    await sleep(250);
    await menuPick(p, "Bot");
    await openMore(p);
    check(await p.eval(`!!document.querySelector('.bot-editor .be-templates') && !document.querySelector('.bot-editor .tpl-card')`), 'template cards start folded');
    await p.click('.be-templates > button');
    check(await p.eval(`document.querySelectorAll('.bot-editor .tpl-card').length >= 3`), "New → More → Bot starts from a template (or from scratch)");
    await ui(p, `m.setBotEditor(null)`);
    await sleep(300);
    check(!p.errors.length, "no page errors (desktop)", p.errors);
    await p.close();
    c.close?.();

    // ── the folded phone ────────────────────────────────────────────────
    console.log(`— phone (${theme})`);
    const q = await device();
    await q.viewport(344, 882, true, 2.625);
    await signIn(q, `Homes phone ${theme}`);
    await q.theme(theme);
    await sleep(600);
    const nb = await vis(q, ".pane-head .head-new");
    await q.hold(nb.cx, nb.cy);
    await sleep(300);
    await menuPick(q, "Scheduled task", true);
    await q.waitFor(`document.querySelector('.job-editor-view h2')`, 8000);
    // Measured once its opening animation has finished (mid-animation it is a little smaller).
    await q.waitFor(`(() => { const v = document.querySelector('.job-editor-view'); return v && v.getAnimations({ subtree: true }).every((a) => a.playState !== 'running'); })()`, 3000);
    const box = await vis(q, ".job-editor-view");
    check(!!box && box.w >= 340 && (await q.eval(`document.querySelector('.job-editor-view').scrollWidth <= innerWidth + 1`)), "on a phone the editor fills the screen, nothing runs off the side", box);
    await q.shot(`${SHOTS}/homes-job-new-phone-${theme}.png`);
    await q.eval(`history.back()`);
    await sleep(500);
    await ui(q, `m.setArchivedOpen(true)`);
    await q.waitFor(`document.querySelector('.archived-view .archived-row')`, 8000).catch(() => {});
    check(await q.eval(`document.querySelector('.archived-view').getBoundingClientRect().width >= 340`), "archived chats: full screen on a phone");
    await q.shot(`${SHOTS}/homes-archived-phone-${theme}.png`);
    await q.eval(`history.back()`);
    await sleep(500);
    await ui(q, `m.openBotEditor(null)`);
    await q.waitFor(`document.querySelector('.bot-editor #be-name')`, 8000);
    check(!(await q.eval(`!!document.querySelector('.bot-editor .bot-tasks, .bot-editor #bot-chat-access')`)), "a new bot on a phone starts short too");
    await q.shot(`${SHOTS}/homes-new-bot-phone-${theme}.png`);
    // Every picture but one belongs to a bot already: the next new one gets that.
    await ui(q, `m.setBotEditor(null)`);
    await sleep(400);
    const left = await q.eval(`Promise.all([__mod('lib/store.ts'), __mod('avatars/index.ts')]).then(([s, a]) => {
      const all = a.ALL_AVATARS.map((x) => 'm:' + x.id), left = all.splice(${theme === "dark" ? 7 : 31}, 1)[0], one = JSON.parse(JSON.stringify(s.state.bots[0]));
      s.setState('bots', all.map((avatar, i) => ({ ...one, id: 'bot_taken' + i, handle: 'taken' + i, name: 'Taken ' + i, avatar })));
      return left;
    })`);
    await ui(q, `m.openBotEditor(null)`);
    await q.waitFor(`document.querySelector('.bot-editor #be-name')`, 8000);
    await q.eval(`(() => { const e = document.querySelector('.bot-editor #be-name'); Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value').set.call(e, 'Storeroom'); e.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await q.clickText(".be-actions button", "Create and edit");
    const list = await wsClient("Homes bots");
    let newest;
    for (let i = 0; i < 40 && !newest; i++) (await sleep(150), newest = (await list.rpc("list_bots", {})).result.find((b) => b.name === "Storeroom"));
    check(!!newest && newest.avatar === left, "a new bot gets a picture that no other bot has", { left, got: newest?.avatar });
    list.close();
    check(!q.errors.length, "no page errors (phone)", q.errors);
    await q.close();
  }
  finish();
});
