// Sidebar tabs, the Notes tab, Settings → Usage, answering board
// snapshot requests (web UI: an error, never a picture), the YOLO icon.
import { MOCK, SHOTS, check, device, finish, mock, run, sidebarPick, signIn, sleep, wsClient } from "./cdp.mjs";
import { DATE, inView, settle } from "./usage-cols.mjs";

const tabSel = (id) => `.sidebar:not(.drawer) .sb-tab#sb-tab-full-${id}`;
const onTab = (p) => p.eval(`document.querySelector('.sidebar [role=tab][aria-selected=true]')?.id.split('-').pop()`);
const more = ".sidebar:not(.drawer) .sb-more";
const moreSelected = (p, label) => p.eval(`document.querySelector('${more}[aria-selected=true]')?.innerText.includes('${label}')`);

run(async () => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const ws = await wsClient("panels script");

  // ── sidebar tabs ──
  const p = await device();
  await p.viewport(1440, 900);
  const requests = [];
  p.on('Network.requestWillBeSent', ({ request }) => requests.push(request.url));
  await p.send('Network.enable');
  const loadedExtras = () => requests.some(url => /\/SidebarExtras\.tsx/.test(url));
  await signIn(p, "Panels desktop");
  await sleep(600);
  check((await onTab(p)) === "chats", "the sidebar opens on Chats");
  const tabs = await p.eval(`[...document.querySelectorAll('.sidebar .sb-tabs[role=tablist] button[role=tab]')].map(t => t.classList.contains('sb-more') ? 'more' : t.id)`);
  check(tabs.join() === 'sb-tab-full-chats,sb-tab-full-bots,more', "the tablist has Chats, Bots and More", tabs);
  check(await p.eval(`document.querySelector('${more}').innerText.includes('More') && !document.querySelector('.sidebar .sb-more-menu')?.getClientRects().length`), "More starts closed");
  const rows = await p.eval(`document.querySelectorAll('.sidebar .sb-scroll .srow').length`);
  const total = await p.eval(`__mod('lib/store.ts').then(m => Object.values(m.state.sessions).filter(s => s.info.kind === 'chat' && !s.info.archived && !s.info.private).length)`);
  check(rows === total && rows > 12, "Chats lists every chat (no cap of 12)", { rows, total });
  // Under each heading the chats of those days, and no other line (tests/chat-list.test.mjs has the calendar).
  const days = await p.eval(`Promise.all([__mod('lib/store.ts'), __mod('lib/chatList.ts')]).then(([{ state }, { dayGroup, listOrder }]) => {
    const today = new Date().setHours(0, 0, 0, 0), want = [];
    for (const i of Object.values(state.sessions).map(s => s.info).filter(i => i.kind === 'chat' && !i.archived && !i.private).sort(listOrder)) {
      const label = i.pinned ? 'Pinned' : dayGroup(i.updated_at, today).label;
      if (!want.includes(label)) want.push(label);
      want.push(i.title);
    }
    const got = [...document.querySelectorAll('.sidebar .sb-scroll :is(.sb-sub, .srow-title)')].map(e => e.firstChild.textContent.trim());
    return { got, same: got.join('|') === want.join('|'), headings: got.filter(t => ['Pinned', 'Today', 'Yesterday'].includes(t)) };
  })`);
  check(days.same && days.headings[0] === 'Pinned' && days.headings.length > 1 && await p.eval(`!document.querySelector('.sidebar .sb-panel-count')`), "Chats stand under Pinned and the days they were last used, without a count header", days);
  const geo = await p.eval(`(() => { const s = document.querySelector('.sidebar .sb-scroll').getBoundingClientRect(); const f = document.querySelector('.sidebar .sb-foot').getBoundingClientRect(); const t = document.querySelector('.sidebar .sb-tabs').getBoundingClientRect(); return { top: s.top, bottom: s.bottom, foot: f.top, tabs: t.bottom }; })()`);
  check(Math.abs(geo.bottom - geo.foot) < 2 && geo.top - geo.tabs <= 8, "the section fills the sidebar from the tabs to the footer", geo);
  check(!(await p.eval(`!!document.querySelector('.sidebar .sb-scroll .brow')`)), "bots are not under the chats");
  check(!loadedExtras(), "the first Chats view does not request the optional sidebar rows");
  await p.click(tabSel("bots"));
  await p.waitFor(`document.querySelectorAll('.sidebar .sb-scroll .brow').length === 3`);
  check(loadedExtras(), "opening Bots requests the sidebar rows");
  check((await onTab(p)) === "bots" && (await p.eval(`document.querySelectorAll('.sidebar .sb-scroll .brow').length`)) === 3, "Bots shows the bots");
  check(await p.eval(`(() => { const r = [...document.querySelectorAll('.sidebar .brow')].find(r => r.textContent.includes('Forge')); return !!r.querySelector('.brow-yolo') && r.querySelector('.brow-yolo').innerHTML.includes('M3.5 3.5l17 17'); })()`), "a YOLO bot shows the struck-through shield, not a bolt");
  await p.shot(`${SHOTS}/panels-bots-desktop.png`, { x: 0, y: 0, width: 270, height: 900 });
  // Keyboard navigation stays on the three visible tabs until More opens.
  await p.eval(`document.querySelector('${tabSel("bots")}').focus()`);
  await p.key("ArrowRight", "ArrowRight", 0, 39);
  check(await p.eval(`document.activeElement.matches('${more}')`), "→ from Bots focuses More");
  await p.key("ArrowDown", "ArrowDown", 0, 40);
  const items = await p.eval(`[...document.querySelectorAll('.sidebar .sb-more-menu .sb-tab[role=menuitemradio]')].map(t => t.getAttribute('aria-label').split(' ·')[0])`);
  check(items.join() === "Channels,Scheduled,Notes" && await p.eval(`document.activeElement.matches('.sb-more-menu [role=menuitemradio]')`), "Down opens More and moves focus into its three sections", items);
  await p.key("Escape", "Escape", 0, 27);
  check(await p.eval(`document.activeElement.matches('${more}') && !document.querySelector('.sb-more-menu')?.getClientRects().length`), "Escape closes More and restores focus");
  await p.key("ArrowRight", "ArrowRight", 0, 39);
  check((await onTab(p)) === "chats", "→ from the last tab wraps to Chats");
  await p.key("ArrowLeft", "ArrowLeft", 0, 37);
  check(await p.eval(`document.activeElement.matches('${more}')`), "← from Chats wraps to More");
  await p.key("Home", "Home", 0, 36);
  check((await onTab(p)) === "chats", "Home: Chats");
  const tabStops = await p.eval(`[...document.querySelectorAll('.sidebar .sb-tabs [role=tab]')].filter(t => t.tabIndex === 0).length`);
  check(tabStops === 1, "one tab stop for the whole row (roving tabindex)", tabStops);
  await p.key("End", "End", 0, 35);
  check(await p.eval(`document.activeElement.matches('${more}')`), "End focuses More");
  await p.key("Enter", "Enter", 0, 13);
  check(await p.eval(`!!document.querySelector('.sidebar .sb-more-menu')?.getClientRects().length`), "Enter opens More");
  await p.key("Escape", "Escape", 0, 27);
  await sidebarPick(p, "channels");
  check(await moreSelected(p, "Channels") && await p.eval(`document.querySelector('.sidebar .sb-panel-count')?.textContent.includes('channel')`), "More → Channels displays the channels and names the active section");
  await sidebarPick(p, "jobs");
  await p.reload(1500);
  await p.waitFor(`document.querySelector('.sidebar .sb-tab')`);
  check(await moreSelected(p, "Scheduled"), "More remembers Scheduled on this device after a reload");
  await p.waitFor(`document.querySelector('.sidebar .sb-panel-count')?.textContent.includes('scheduled task')`);
  const due = await p.eval(`[...document.querySelectorAll('.sidebar .sb-scroll .srow')].map((r) => [r.querySelector('.srow-meta').textContent, r.querySelector('.state-line').textContent])`);
  check(due.length === 4 && due.every(([at, how]) => /^Next run .*\d/.test(at) && /^(Every|Weekdays)/.test(how)), "Scheduled lists the jobs, each with when it runs next and how often", due);

  // badges: due / failed job, needs-you, working
  await p.click(more);
  check(await p.eval(`document.querySelector('${tabSel("jobs")}')?.getAttribute('aria-checked') === 'true'`), "Scheduled is checked when More reopens");
  // (Open, its own rows say it. The sign is for who is in another list.)
  const signOf = () => p.eval(`document.querySelector('${tabSel("jobs")} .sb-tab-sign').innerHTML`), open = await signOf();
  await p.key("Escape", "Escape", 0, 27);
  await p.click(tabSel("bots"));
  await p.click(more);
  const sign = await signOf();
  const failed = await p.eval(`__mod('lib/store.ts').then(m => m.state.jobs.some(j => j.enabled && j.last_status === 'error'))`);
  check(!open && failed === /sq-approval/.test(sign) && !/sq-error|sb-tab-dot/.test(sign), "Scheduled has the square for a failed run when one failed and another list is open, and none for one that is only due", { failed, sign, open });
  await p.click(tabSel("jobs"));
  await ws.rpc("send", { session_id: "ses_2b7e91c04d5a", content: [{ type: "text", text: "delete the build cache please" }], delivery: "auto" });
  await p.waitFor(`document.querySelector('${tabSel("chats")} .sb-tab-sign .sq-approval')`, 15000).catch(() => {});
  check(await p.eval(`!!document.querySelector('${tabSel("chats")} .sb-tab-sign .sq-approval')`), "a chat waiting for approval puts its sign on the Chats tab");
  check(/1 needs you/.test(await p.eval(`document.querySelector('${tabSel("chats")}').getAttribute('aria-label')`)), "…and says so to screen readers");
  await p.shot(`${SHOTS}/panels-badges-desktop.png`, { x: 0, y: 0, width: 270, height: 260 });
  await ws.rpc("abort", { session_id: "ses_2b7e91c04d5a" });

  // search works across the tabs
  await p.eval(`document.querySelector('.sidebar .sb-search input').focus()`);
  await p.type("nova");
  await sleep(700);
  const groups = await p.eval(`[...document.querySelectorAll('.sidebar .sb-group')].map(g => g.dataset.group)`);
  check(groups.includes("bots"), "searching from Scheduled still finds a bot", groups);
  await p.click(more);
  const counts = await p.eval(`[...document.querySelectorAll('.sidebar .sb-tab[id^="sb-tab-full-"]:not(.sb-more)')].map(t => [t.id, t.querySelector('.sb-tab-n')?.textContent])`);
  check(counts.length === 5 && counts.every(([, n]) => /^\d+$/.test(n)) && counts.some(([id, n]) => id.endsWith('-bots') && Number(n) > 0), "all five sections show search counts, including the More items", counts);
  await p.click(tabSel("notes"));
  check(await moreSelected(p, "Notes") && await p.eval(`document.querySelector('.sidebar .sb-search input').value === 'nova' && !!document.querySelector('.sidebar .sb-group[data-group="bots"] .brow')`), "More → Notes keeps the global query and the matching bot visible");
  await p.click(tabSel("bots"));
  await sleep(500);
  check((await onTab(p)) === "bots", "clicking a tab while searching selects it (and jumps to its results)");
  await p.shot(`${SHOTS}/panels-search-desktop.png`, { x: 0, y: 0, width: 270, height: 900 });
  await p.eval(`document.querySelector('.sidebar .sb-search input').focus()`);
  await p.key("Escape", "Escape", 0, 27);
  await sleep(200);
  check((await p.eval(`!document.querySelector('.sidebar .sb-group')`)) && (await onTab(p)) === "bots", "clearing the search goes back to the tab");

  // ── notes ──
  await sidebarPick(p, "notes");
  await sleep(200);
  check(
    await p.eval(`/^Notes keep .*, like a packing list\\.$/.test(document.querySelector('.sidebar .sb-none p')?.textContent ?? '') && document.querySelector('.sidebar .sb-none button')?.textContent.trim() === 'New note' && !document.querySelector('.sidebar .sb-panel-count')`),
    "an empty library says what notes are for, with the button for the first one",
  );
  await p.click(".topbar .tb-new-more");
  await sleep(250);
  await p.clickText(".menu-pop .menu-item", "Note");
  await sleep(1200);
  const notePane = await p.eval(`__mod('lib/workspace.ts').then(m => { const f = m.workspace.focused(); return JSON.parse(JSON.stringify(m.workspace.panes[f]?.content ?? null)); })`);
  check(notePane?.type === "note", "New opens the new note in a tile", notePane);
  const mine = await p.eval(`[...document.querySelectorAll('.sidebar .nrow')].map(r => [r.querySelector('.nrow-title').textContent, !!r.closest('.note-agent-group'), r.classList.contains('active'), /\\bYou\\b/.test(r.textContent)])`);
  check(mine.length === 1 && !mine[0][1] && mine[0][2] && !mine[0][3], "it is listed as yours without saying so, marked as the focused tile", mine);
  // an agent writes one: live, with the chat that wrote it
  await p.click(tabSel("chats"));
  const agentNote = (await ws.rpc("mock_agent_note", { session_id: "ses_91d0c3e7a8b2", title: "RFC 9110 caching: key points", content: "## Freshness\n\nmax-age wins over Expires." })).result;
  // …and one from some days ago.
  const older = (await ws.rpc("mock_note_seed", { title: "An older reference", days: 3, content: "From some days ago." })).result;
  await sleep(400);
  await p.click(more);
  const counted = `(document.querySelector('${tabSel("notes")} .sb-tab-badge.fresh')?.textContent ?? null)`;
  await p.waitFor(`${counted} === "2"`, 5000).catch(() => {});
  const fresh = await p.eval(counted);
  check(fresh === "2", "every note from an agent counts on the Notes tab", fresh);
  // One of them is opened, the list stays closed.
  await p.key("Escape", "Escape", 0, 27);
  const news = () => p.eval(`document.querySelector('${tabSel("notes")} .sb-tab-badge.fresh')?.textContent ?? null`);
  const [was, read] = await p.eval(`Promise.all([__mod('lib/notes.ts'), __mod('lib/workspace.ts')]).then(([n, w]) => [w.workspace.focused(), n.openNote(${JSON.stringify(older.id)})])`);
  const says = (words) => p.waitFor(`document.querySelector('[data-pane-id="${read}"]')?.textContent.includes('${words}')`, 8000);
  await says("From some days ago");
  await p.click(more);
  check((await news()) === "1", "a note that was opened isn't news any more, the other one is", await news());
  await p.key("Escape", "Escape", 0, 27);
  // Its agent changes it while it is open in front of one.
  await ws.rpc("mock_agent_edit", { id: older.id, append: "And from today." });
  await says("And from today");
  await p.click(more);
  check((await news()) === "1", "…also when its agent changes it in front of one", await news());
  await p.key("Escape", "Escape", 0, 27);
  await p.eval(`__mod('lib/workspace.ts').then((w) => { w.closePane(${JSON.stringify(read)}); w.focusPane(${JSON.stringify(was)}); })`);
  await p.click(more);
  await p.click(tabSel("notes"));
  await sleep(300);
  // What an agent made within a day stands among your notes, newest first, and says whose it is; the older ones
  // are grouped under "Made by agents", by the chat that wrote them.
  const listed = await p.eval(`[...document.querySelectorAll('.sidebar .nrow')].map(r => ({ t: r.querySelector('.nrow-title').textContent, by: r.querySelector('.nrow-by')?.textContent ?? '', prev: r.querySelector('.nrow-preview')?.textContent ?? '', time: r.querySelector('.nrow-time').textContent, shown: r.checkVisibility() && r.getBoundingClientRect().height > 0, agents: !!r.closest('.note-agent-group') }))`);
  const fromAgent = listed[0];
  check(fromAgent?.t === "RFC 9110 caching: key points" && fromAgent.shown && !fromAgent.agents && fromAgent.by === "From a chat · " && fromAgent.prev.includes("Expires"), "the agent's new note is the first one, with its preview and that a chat wrote it", listed);
  check(/^\d{1,2}:\d\d/.test(fromAgent?.time ?? ""), "…and when it changed", fromAgent?.time);
  await p.click(more);
  check(await p.eval(`!!document.querySelector('${tabSel("notes")}[aria-checked=true]') && !document.querySelector('${tabSel("notes")} .sb-tab-badge.fresh')`), "reopening More shows Notes selected and the badge cleared");
  await p.key("Escape", "Escape", 0, 27);
  check(listed.filter((r) => !r.agents && !r.by).length === 1 && !listed[1].agents && !listed[1].by, "your own notes follow, without a word about whose they are", listed);
  check(listed.filter((r) => r.agents).map((r) => r.t).join() === "An older reference", "an agent's older notes are in Made by agents", listed);
  const byChat = await p.eval(`[...document.querySelectorAll('.sidebar .note-agent-group details > summary')].map(s => s.textContent.trim())`);
  check(byChat.length === 1 && /^An agent\s*1$/.test(byChat[0]), "…grouped by who wrote them", byChat);
  await p.shot(`${SHOTS}/panels-notes-desktop.png`, { x: 0, y: 0, width: 270, height: 900 });
  await p.theme("light");
  await sleep(200);
  await p.shot(`${SHOTS}/panels-notes-desktop-light.png`, { x: 0, y: 0, width: 270, height: 900 });
  await p.theme("dark");
  // search finds notes
  await p.eval(`document.querySelector('.sidebar .sb-search input').focus()`);
  await p.type("expires");
  await sleep(500);
  check(await p.eval(`document.querySelector('.sidebar .sb-group[data-group="notes"] .nrow-by')?.textContent`) === "From a chat · ", "search finds a note by its text and says whose it is");
  await p.key("Escape", "Escape", 0, 27);
  // open from the list
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('ses_2b7e91c04d5a', { pane: m.workspace.focused() }))`);
  await sleep(300);
  await p.clickText(".sidebar .nrow .nrow-title", "RFC 9110");
  await sleep(600);
  const opened = await p.eval(`__mod('lib/workspace.ts').then(m => { const f = m.workspace.focused(); return JSON.parse(JSON.stringify(m.workspace.panes[f]?.content ?? null)); })`);
  check(opened?.type === "note" && opened.noteId === agentNote.id, "clicking a note opens it as a tile", opened);
  // Opened and left as it was, a note keeps its line in the list: the first cells of a table, not its marks.
  const dates = (await ws.rpc("save_note", { title: "Frost dates", content: "# Frost dates\n\n| What | When |\n| --- | --- |\n| Beans | April 20 |\n| Peas | March 12 |\n\n- [ ] Ask **Remi** about the *last* one\n" })).result;
  const line = () => p.eval(`[...document.querySelectorAll('.sidebar .nrow')].find(r => r.querySelector('.nrow-title').textContent === 'Frost dates')?.querySelector('.nrow-preview')?.textContent ?? null`);
  await sleep(400);
  const unopened = await line();
  await p.clickText(".sidebar .nrow .nrow-title", "Frost dates");
  await p.waitFor(`document.querySelector('.pane.focused .note-ed .cm-content')?.innerText.includes('Remi')`, 8000).catch(() => {});
  await sleep(400);
  check(/Beans/.test(unopened ?? "") && !/[|*[]/.test(unopened) && (await line()) === unopened, "a note's line in the list is the same after it was opened", [unopened, await line()]);
  await p.eval(`__mod('lib/workspace.ts').then(m => m.closePane(m.paneShowingNote('${dates.id}')))`);
  await ws.rpc("delete_note", { id: dates.id });
  await p.clickText(".sidebar .nrow .nrow-title", "RFC 9110");
  await sleep(300);
  // rename (menu → prompt)
  await p.eval(`(() => { const r = [...document.querySelectorAll('.sidebar .nrow')].find(r => r.textContent.includes('RFC 9110')); r.querySelector('.srow-more').click(); })()`);
  await sleep(250);
  await p.clickText(".menu [role=menuitem], .menu button", "Rename");
  await sleep(250);
  await p.eval(`(() => { const i = document.querySelector('.modal input'); i.select(); })()`);
  await p.type("Caching cheat sheet");
  await p.key("Enter", "Enter", 0, 13);
  await sleep(600);
  const renamed = (await ws.rpc("get_note", { id: agentNote.id })).result;
  check(renamed.title === "Caching cheat sheet" && renamed.content.includes("max-age") && renamed.version === 2, "Rename keeps the content and bumps the version", renamed);
  check(await p.eval(`[...document.querySelectorAll('.sidebar .nrow-title')].some(e => e.textContent === 'Caching cheat sheet')`), "the list shows the new title");
  // someone else renames it at the same time: a conflict is retried on the latest version
  await ws.rpc("save_note", { id: agentNote.id, title: "Caching cheat sheet", content: renamed.content + "\n\nMore.", base_version: 2 });
  // delete (menu → confirm)
  await p.eval(`(() => { const r = [...document.querySelectorAll('.sidebar .nrow')].find(r => r.textContent.includes('Caching')); r.querySelector('.srow-more').click(); })()`);
  await sleep(250);
  await p.clickText(".menu [role=menuitem], .menu button", "Delete");
  await sleep(250);
  const confirmText = await p.eval(`document.querySelector('.modal')?.textContent ?? ''`);
  check(/Delete note\?/.test(confirmText) && /for good/.test(confirmText), "Delete asks first", confirmText.slice(0, 120));
  await p.clickText(".modal button", "Delete");
  await sleep(600);
  check((await ws.rpc("get_note", { id: agentNote.id })).error?.code === "not_found", "…and deletes it on the server");
  check(!(await p.eval(`[...document.querySelectorAll('.sidebar .nrow-title')].some(e => e.textContent.includes('Caching'))`)), "…and from the list");
  // removed elsewhere: live
  const other = (await ws.rpc("save_note", { title: "Shopping list", content: "- milk" })).result;
  await sleep(300);
  check(await p.eval(`[...document.querySelectorAll('.sidebar .nrow-title')].some(e => e.textContent === 'Shopping list')`), "a note made on another device shows up live");
  await ws.rpc("delete_note", { id: other.id });
  await sleep(300);
  check(!(await p.eval(`[...document.querySelectorAll('.sidebar .nrow-title')].some(e => e.textContent === 'Shopping list')`)), "…and goes when it is deleted there");

  // ── usage ──
  await p.eval(`__mod('lib/ui.ts').then(m => m.openSettings('usage'))`);
  await p.waitFor(`document.querySelector('.usage .kpi')`, 8000);
  await sleep(300);
  const want = (await ws.rpc("get_usage", { from: await p.eval(`(() => { const d = new Date(); d.setHours(0,0,0,0); d.setDate(d.getDate() - 29); return d.getTime(); })()`) })).result;
  const kpis = await p.eval(`[...document.querySelectorAll('.usage .kpi')].map(k => [k.querySelector('.kpi-label').textContent, k.querySelector('.kpi-value').textContent])`);
  check(kpis[0][1] === want.total.requests.toLocaleString("en-US") || kpis[0][1].replace(/\D/g, "") === String(want.total.requests), "30 days: the request total matches the server", { kpis, want: want.total.requests });
  // The cost KPI is "At API prices" (an estimate; the toggle offers "Subscription").
  const costKpi = kpis[kpis.length - 1];
  check(costKpi[0] === "At API prices" && costKpi[1].startsWith("$"), "the cost says which prices it uses", costKpi);
  let cols = await inView(p);
  check(cols.length === 30, "30 days: a column per day", cols.length);
  const legend = await p.eval(`[...document.querySelectorAll('.usage-models li')].map(l => l.textContent)`);
  check(legend.length === 6, "a list under the chart names each model (with ChatGPT and an OpenRouter model)", legend);
  const modelRows = await p.eval(`document.querySelectorAll('.usage-table tbody tr').length`);
  check(modelRows >= 4, "a row per model", modelRows);
  const unknownCost = await p.eval(`[...document.querySelectorAll('.usage-table tbody tr')].find(r => r.textContent.includes('Mistral'))?.lastElementChild.textContent`);
  check(unknownCost === "Unknown", "a cloud model without a known price shows Unknown, not $0", unknownCost);
  const rateLabel = await p.eval(`[...document.querySelectorAll('.usage-table-models tbody tr')].find(r => r.textContent.includes('Mistral'))?.querySelector('.usage-model-rate')?.innerText`);
  check(rateLabel === 'Rate unavailable', 'missing cloud rates are labeled, not estimated as zero', rateLabel);
  const localCost = await p.eval(`[...document.querySelectorAll('.usage-table tbody tr')].find(r => r.textContent.includes('Qwen'))?.lastElementChild.textContent`);
  check(localCost === "Free", "a local model nobody priced is Free", localCost);
  const kinds = await p.eval(`[...document.querySelectorAll('.usage-kind-name')].map(e => e.textContent)`);
  check(["Chats", "Helpers", "Memory & learning", "Chat titles", "Summaries", "Scheduled tasks"].every((k) => kinds.includes(k)), "a line for each kind of request", kinds);
  check(/estimates/.test(await p.eval(`document.querySelector('.usage-note').textContent`)), "plain words: costs are estimates");
  // hover + keyboard
  cols = await inView(p);
  await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: cols[19].x, y: cols[19].y });
  await sleep(200);
  const named = () => p.eval(`({ when: ${DATE}, picked: !!document.querySelector('.usage-back'), dim: !!document.querySelector('.usage-bars.dim') })`);
  let at = await named();
  check(at.when === cols[19].when && at.dim && !at.picked, "hovering a day names it and quiets the others", at);
  await p.shot(`${SHOTS}/panels-usage-hover-desktop.png`);
  await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 });
  await p.eval(`document.querySelector('.usage-plot svg').focus()`);
  await p.key("ArrowLeft", "ArrowLeft", 0, 37);
  at = await named();
  check(at.picked && at.when === "Today", "the chart can be read with the arrow keys", at);
  await p.key("Escape", "Escape", 0, 27);
  await p.eval(`document.querySelector('.usage-plot svg').blur()`);
  // stack off: one series
  await p.click(".usage-stack-toggle .toggle");
  await sleep(200);
  check((await p.eval(`document.querySelectorAll('.usage-models li').length`)) === 0, "By model off: one series, no list of models");
  await p.click(".usage-stack-toggle .toggle");
  // periods
  const unit = () => p.eval(`document.querySelector('.usage-plot svg').dataset.unit`);
  await p.clickText(".usage-ranges button", "1W");
  await settle(p);
  check((await inView(p)).length === 7, "7 days: seven columns");
  await p.clickText(".usage-ranges button", "1D");
  await settle(p);
  check((await unit()) === "hour" && (await inView(p)).length === 24 && (await p.eval(`!!document.querySelector('.usage .kpi')`)), "Today: its 24 hours, with the totals", await unit());
  await p.clickText(".usage-ranges button", "All");
  await settle(p);
  const allBars = (await inView(p)).length;
  check(allBars > 60 && (await unit()) === "day", "All: the whole history", { allBars, unit: await unit() });
  // colours follow the model, not its rank
  const colorOf = (name) => p.eval(`(() => { const l = [...document.querySelectorAll('.usage-models li')].find(l => l.textContent.includes(${JSON.stringify(name)})); return l?.querySelector('.usage-swatch').style.background; })()`);
  const haikuAll = await colorOf("Haiku");
  await p.clickText(".usage-chart-bar .segmented button", "Requests");
  await sleep(300);
  check(!!haikuAll && (await colorOf("Haiku")) === haikuAll, "a model keeps its colour when the measure re-ranks the models", [haikuAll, await colorOf("Haiku")]);
  await p.clickText(".usage-chart-bar .segmented button", "Tokens");
  await p.clickText(".usage-ranges button", "1M");
  await settle(p);
  // Usage is a section of its own: Escape closes Settings.
  await p.key("Escape", "Escape", 0, 27);
  await sleep(300);
  check(!(await p.eval(`!!document.querySelector('.settings-layout')`)), "Escape closes Settings from Usage (a section of its own)");

  // ── board snapshots: the web UI never sends a picture ──
  const board = await mock("/__mock/board", { session_id: "ses_2b7e91c04d5a", kind: "markdown", title: "Snapshot check", ask: false });
  await sleep(400);
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openBoard(${JSON.stringify(board.id)}))`);
  await sleep(800);
  const paneId = await p.eval(`__mod('lib/workspace.ts').then(m => m.paneShowingBoard(${JSON.stringify(board.id)}))`);
  const vis = await p.eval(`__mod('lib/look.ts').then(m => { const r = m.visibleTileRect(${JSON.stringify(paneId)}); return 'rect' in r ? { x: r.rect.x, y: r.rect.y, w: r.rect.width, h: r.rect.height } : r; })`);
  const body = await p.box(`section.pane[data-pane-id="${paneId}"] .board-body`);
  check(vis.w > 100 && Math.abs(vis.x - body.x) < 1 && Math.abs(vis.y - body.y) < 1 && Math.abs(vis.h - body.h) < 1, "the capture rect is exactly the board's content area (not its header)", { vis, body });
  await p.eval(`__mod('lib/ui.ts').then(m => m.openSettings('safety'))`);
  await p.waitFor(`document.querySelector('.sec-safety .advanced-block .disclosure')`, 8000).catch(() => {});
  await p.eval(`document.querySelector('.sec-safety .advanced-block .disclosure')?.click()`);
  await sleep(400);
  const covered = await p.eval(`__mod('lib/look.ts').then(m => m.visibleTileRect(${JSON.stringify(paneId)}))`);
  check(!!covered.error, "a dialog over the tile counts as not visible", covered);
  const lookToggle = await p.eval(`[...document.querySelectorAll('.setting-title')].some(e => e.textContent.includes('look at whiteboards'))`);
  check(!lookToggle, "the browser UI doesn't offer the look switch (it can't take pictures)");
  await p.key("Escape", "Escape", 0, 27);
  await sleep(300);
  // another mosaic (its own may be the first or, when that was full, the second)
  const own = await p.eval(`__mod('lib/workspace.ts').then(m => m.workspace.active())`);
  await p.eval(`__mod('lib/workspace.ts').then(m => m.switchWorkspace(${own ? 0 : 1}))`);
  await sleep(400);
  const away = await p.eval(`__mod('lib/look.ts').then(m => m.visibleTileRect(${JSON.stringify(paneId)}))`);
  check(!!away.error, "a tile on another mosaic isn't visible", away);
  await p.eval(`__mod('lib/workspace.ts').then(m => m.switchWorkspace(${own}))`);
  await sleep(400);
  // the server asks: the browser answers with an error, never an image
  const before = (await (await fetch(MOCK + "/__mock/snapshots")).json()).length;
  await ws.rpc("send", { session_id: "ses_2b7e91c04d5a", content: [{ type: "text", text: "look at the board" }], delivery: "auto" });
  await sleep(2500);
  const snaps = (await (await fetch(MOCK + "/__mock/snapshots")).json()).slice(before);
  check(snaps.length >= 1 && snaps.every((s) => !s.image && s.error === "can't capture on this device"), "asked to look, the web UI answers “can't capture on this device”", snaps);
  check(!(await p.eval(`__mod('lib/look.ts').then(m => m.lookedAt(${JSON.stringify(board.id)}))`)), "no “looked at this” mark without a picture");
  check(p.errors.length === 0, "no errors in the page", p.errors);
  await p.close();

  // ── a visual in the chat: only the part of it that shows, and only then ──
  {
    const { session } = await mock("/__mock/visual-chat", { count: 1, kinds: ["compare"], more: [["And then?", "One more line.\n\n".repeat(60)]] });
    const v = await device();
    await v.viewport(1440, 900);
    await signIn(v, "Visual looks");
    await v.eval(`__mod('lib/workspace.ts').then(m => m.openSession(${JSON.stringify(session.id)}, { pane: m.workspace.focused() }))`);
    await v.waitFor(`document.querySelector('.ivis[data-board] .ivis-body')`, 8000);
    const id = await v.eval(`document.querySelector('.ivis[data-board]').dataset.board`);
    // Its content's box, what the capture would take, and the box of what scrolls around it.
    const look = () => v.eval(`__mod('lib/look.ts').then((m) => {
      const body = document.querySelector('.ivis[data-board="${id}"] .ivis-body');
      let scroller = body.parentElement;
      while (!/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
      const s = scroller.getBoundingClientRect(), b = body.getBoundingClientRect(), r = m.visibleVisualRect("${id}");
      return { error: r.error, r: r.rect && [r.rect.left, r.rect.top, r.rect.right, r.rect.bottom], b: [b.left, b.top, b.right, b.bottom], s: [s.left, s.top, s.right, s.bottom] };
    })`);
    // The user's own wheel over the chat (a script's scroll would be followed back to the end).
    const wheel = async (deltaY) => {
      const { s } = await look();
      await v.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: s[0] + 20, y: (s[1] + s[3]) / 2, deltaX: 0, deltaY });
      await sleep(600);
    };
    const near = (a, b) => a?.every((x, i) => Math.abs(x - b[i]) < 1);
    const gone = await look();
    check(!!gone.error, "a visual scrolled out of view: no picture", gone);
    await wheel(gone.b[1] - gone.s[1] - 100);
    const whole = await look();
    check(near(whole.r, whole.b), "a visual in view: the picture is exactly its content", whole);
    await wheel(whole.b[1] - whole.s[1] + 60);
    const part = await look();
    check(part.r && Math.abs(part.r[1] - part.s[1]) < 1 && part.r[3] - part.r[1] < part.b[3] - part.b[1] - 50, "partly scrolled away: only what shows below the chat's edge", part);
    await wheel(part.b[1] - part.s[1] - 100);
    await v.eval(`__mod('lib/ui.ts').then(m => m.openSettings('safety'))`);
    await sleep(400);
    const under = await look();
    check(!!under.error, "a dialog over the chat: no picture", under);
    check(v.errors.length === 0, "visual looks: no errors in the page", v.errors);
    await v.close();
  }

  // ── phone and fold: the drawer ──
  for (const [name, w, h] of [["phone", 412, 915], ["fold", 884, 1104]]) {
    const m = await device();
    await m.viewport(w, h, true, 2);
    await signIn(m, `Panels ${name}`);
    await m.eval(`__mod('lib/ui.ts').then(u => u.setDrawerOpen(true))`);
    await sleep(500);
    const heights = await m.eval(`[...document.querySelectorAll('.drawer-layer.open .sb-tabs [role=tab]')].map(t => t.getBoundingClientRect().height)`);
    check(heights.length === 3 && heights.every(h => h >= 34), `${name}: the three drawer tabs have taller touch targets`, heights);
    await sidebarPick(m, "bots", true);
    await sleep(300);
    check((await m.eval(`document.querySelector('.sidebar.drawer .sb-tab[aria-selected="true"]').id.endsWith('bots')`)), `${name}: tapping a tab switches`);
    await m.shot(`${SHOTS}/panels-drawer-bots-${name}.png`);
    await sidebarPick(m, "notes", true);
    await m.waitFor(`document.querySelector('.drawer-layer.open .notes-list')`);
    check(await m.eval(`document.querySelector('.drawer-layer.open .sb-more[aria-selected=true]')?.innerText.includes('Notes')`), `${name}: tapping More then Notes switches sections without closing the drawer`);
    await sleep(300);
    await m.shot(`${SHOTS}/panels-drawer-notes-${name}.png`);
    await m.eval(`__mod('lib/ui.ts').then(u => { u.setDrawerOpen(false); u.openSettings('usage'); })`);
    await sleep(1200);
    await m.shot(`${SHOTS}/panels-usage-${name}.png`);
    const overflow = await m.eval(`(() => { const b = document.querySelector('.settings-body'); return b.scrollWidth - b.clientWidth; })()`);
    check(overflow <= 1, `${name}: Usage fits the width (tables scroll inside their card)`, overflow);
    check(m.errors.length === 0, `${name}: no errors`, m.errors);
    await m.close();
  }
  ws.close();
  finish();
});
