// One New chat in the top bar, one global search, always available sections,
// a new mosaic that starts with a new chat, three suggestions on a new chat, and a
// count of the controls a newcomer sees first (desktop and phone), so the first screen stays lean.
// Desktop, a folded phone (344 px) and an unfolded one, light and dark.
import { SHOTS, check, device, finish, menuLabels, menuPick, mock, run, signIn, sleep } from "./cdp.mjs";

const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => { ${js} })`);
const store = (p, js) => p.eval(`__mod('lib/store.ts').then(m => { ${js} })`);
/** What a newcomer has: no chats, bots or scheduled tasks (cleared on this page only). */
const emptyAccount = (p) => store(p, `for (const k of Object.keys(m.state.sessions)) m.setState('sessions', k, undefined); m.setState('bots', []); m.setState('jobs', []); m.setState('archived', []);`);
/** Visible controls (buttons, links, fields, tabs, switches) inside `root`. */
const controls = (p, root = "body") =>
  p.eval(`(() => {
    const root = document.querySelector(${JSON.stringify(root)});
    if (!root) return null;
    const els = [...root.querySelectorAll('button, a[href], input:not([type=hidden]), select, textarea, [role=tab], [role=radio], [role=switch], [role=menuitem], [role=option]')]
      .filter((e) => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden')
      .filter((e) => { const b = e.getBoundingClientRect(); return b.bottom > 0 && b.right > 0 && b.top < innerHeight && b.left < innerWidth; });
    return [...new Set(els)].length;
  })()`);
const shown = (p, sel) => p.eval(`[...document.querySelectorAll(${JSON.stringify(sel)})].some((e) => { const r = e.getBoundingClientRect(); return r.width && r.left >= 0 && r.right <= innerWidth + 1 && getComputedStyle(e).visibility !== 'hidden'; })`);
const tabs = (p, side = ".sidebar") => p.eval(`[...document.querySelectorAll('${side} .sb-tabs [role=tab]')].map(t => (t.querySelector('.sb-tab-label') ?? t).innerText.trim())`);
const vis = (p, sel) =>
  p.eval(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((e) => { const r = e.getBoundingClientRect(); return r.width && r.left >= 0 && r.right <= innerWidth + 1; }); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, r: r.right, b: r.bottom, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 }; })()`);
const counts = {};

run(async () => {
  for (const theme of ["dark", "light"]) {
    // ── a computer ──────────────────────────────────────────────────────────
    console.log(`— desktop (${theme})`);
    await mock("/__mock/reset");
    await mock("/__mock/mosaics/reset");
    const p = await device();
    await p.viewport(1440, 900);
    await signIn(p, `Simple desktop ${theme}`);
    await p.theme(theme);
    await sleep(600);

    // A returning user and a newcomer get the same navigation.
    check((await tabs(p)).join() === "Chats,Bots,More", "a returning user's sidebar has Chats, Bots and More", await tabs(p));
    const headings = await p.eval(`[...document.querySelectorAll('.sidebar .sb-scroll .sb-sub')].map((h) => h.textContent.trim())`);
    await p.click(".sidebar .sb-more");
    await p.waitFor(`document.querySelector('.sidebar .sb-more-menu .sb-archived')`, 8000).catch(() => {});
    const inMore = await p.eval(`[...document.querySelectorAll('.sidebar .sb-more-menu [role^=menuitem]')].map((t) => t.querySelector('.sb-tab-label').textContent)`);
    check(inMore.join() === "Channels,Scheduled,Notes,Archived chats" && headings[0] === "Pinned" && !headings.some((h) => /Archived/.test(h)), "the way to the archived chats is the last row of More, no word beside a heading of the list", { inMore, headings });
    await p.key("Escape", "Escape", 0, 27);
    check(!(await p.eval(`!!document.querySelector('.sidebar .sb-panel-link, .sidebar .sb-panel-add')`)), "…and the list's head has no + New");
    counts[`desktop returning (${theme})`] = await controls(p);
    await p.shot(`${SHOTS}/simple-returning-desktop-${theme}.png`);

    // A newcomer.
    await emptyAccount(p);
    await sleep(600);
    check((await tabs(p)).join() === "Chats,Bots,More", "a newcomer has the same three tabs", await tabs(p));
    await p.click(".sidebar .sb-more");
    const sections = await p.eval(`[...document.querySelectorAll('.sidebar .sb-more-menu .sb-tab')].map(t => t.querySelector('.sb-tab-label').textContent)`);
    check(sections.join() === "Channels,Scheduled,Notes", "all three More sections remain available when empty, and there is no way to an empty archive", sections);
    await p.key("Escape", "Escape", 0, 27);
    const first = await p.eval(`document.querySelector('.sidebar .sb-first')?.textContent ?? ''`);
    check(first.trim() === "Your chats will be kept here.", "an empty chat list says what it is for in one short sentence", first);
    // (A new chat tile's title reads "New chat" too: a name, not a button you can press.)
    const newChats = await p.eval(`[...document.querySelectorAll('button')].filter((b) => b.getClientRects().length && !b.disabled && /new chat/i.test(b.getAttribute('aria-label') ?? b.textContent)).map((b) => b.className + ': ' + (b.getAttribute('aria-label') ?? b.textContent.trim()).slice(0, 40))`);
    check(newChats.length === 1 && await shown(p, '.topbar .tb-new-main') && await shown(p, '.sidebar .sb-top .sb-toggle svg'), "New chat appears only in the top bar and the sidebar has a visible collapse icon", newChats);
    check(!(await p.eval(`!!document.querySelector('.sb-kbd, .sb-private, .tb-search, .topbar [aria-label="Keyboard shortcuts"], [aria-label^="New mosaic"]')`)) && await shown(p, '.topbar .ws-pill.active') && await shown(p, '.topbar [aria-label="All mosaics"]'), "no extra Private, New mosaic, search or shortcut buttons, with mosaic navigation still reachable");
    check((await p.eval(`document.querySelectorAll('input[type=search], .sb-search input').length`)) === 1, "one search box (the sidebar's)");
    check(await p.eval(`document.querySelector('.sidebar .sb-foot [aria-label="Settings"]')?.innerText.trim() === 'Settings'`), "the footer spells out Settings");
    check(await shown(p, '.sidebar .sb-foot .conn, .sidebar .sb-foot .conn-badge[data-state="connected"]') && !(await shown(p, '.sidebar .sb-foot .conn-name, .sidebar .sb-foot .conn-sub')), "the connected footer shows compact status without server details");
    const top = await p.eval(`[...document.querySelectorAll('.topbar button')].filter((b) => b.getClientRects().length).map((b) => b.getAttribute('aria-label'))`);
    check(JSON.stringify(top) === JSON.stringify(["Mosaic 1: 1 tile", "All mosaics", "New chat", "More new things"]), "the top bar holds the requested mosaic tab, All mosaics, New chat and its menu", top);
    const nb = await p.box(".topbar .tb-new");
    check(!!nb && 1440 - (nb.x + nb.w) < 16, "…at the top right", nb);
    const tips = await p.eval(`[...document.querySelectorAll('.pane .hero-tips .suggestion')].map((b) => b.textContent.trim())`);
    check(tips.length === 3 && !(await p.eval(`!!document.querySelector('.try-tips, .try-card')`)), "a new chat offers three one-line suggestions, no paragraph", tips);
    const n = await controls(p);
    counts[`desktop newcomer (${theme})`] = n;
    const added = await p.eval(`[...document.querySelectorAll('.topbar .ws-pill, .topbar .tb-mosaics, .composer .voice-call')].filter(e => e.getClientRects().length).map(e => e.className)`);
    check(added.length === 3 && n - added.length <= 20, `a newcomer's original controls stay within 20, plus the mosaic tab, All mosaics and voice conversation`, { total: n, added });
    await p.shot(`${SHOTS}/simple-first-desktop-${theme}.png`);

    await p.key("k", "KeyK", 2, 75);
    await p.waitFor(`document.querySelector('.palette input')`);
    check(await shown(p, '.palette input'), "Ctrl+K opens the command palette without a sidebar shortcut button");
    await p.key("Escape", "Escape", 0, 27);
    await p.waitFor(`!document.querySelector('.palette')`);
    // The New menu: four everyday things, the rest behind More (in place).
    await p.click(".topbar .tb-new-more");
    await sleep(300);
    check(JSON.stringify(await menuLabels(p)) === JSON.stringify(["Chat", "Private chat", "Note", "Web view", "More"]), "New: Chat, Private chat, Note, Web view, More", await menuLabels(p));
    const hint = await p.eval(`[...document.querySelectorAll('.menu-pop .menu-item')][0]?.querySelector('.menu-hint')?.textContent ?? null`);
    check(/N$/.test(hint ?? ""), "…Chat shows its shortcut", hint);
    const focusedBefore = await p.eval(`document.activeElement?.textContent ?? ''`);
    await p.eval(`document.querySelector('.menu-pop .menu-more').focus()`);
    await p.key("Enter", "Enter", 0, 13);
    await sleep(300);
    check(JSON.stringify(await menuLabels(p)) === JSON.stringify(["Chat", "Private chat", "Note", "Web view", "Bot", "Channel", "Scheduled task", "Terminal", "Mosaic"]), "More (by keyboard) opens in place: Bot, Channel, Scheduled task, Terminal, Mosaic", await menuLabels(p));
    check(/Bot/.test(await p.eval(`document.activeElement?.textContent ?? ''`)), "…and the keyboard goes on from its first row", { before: focusedBefore, now: await p.eval(`document.activeElement?.textContent ?? ''`) });
    check(await p.eval(`!document.querySelector('.menu-pop')?.classList.contains('as-sheet')`), "…in the same compact menu");
    await p.shot(`${SHOTS}/simple-new-menu-desktop-${theme}.png`);
    // Mosaic: a new screen of tiles; its pills and All mosaics appear once there are two.
    await menuPick(p, "Mosaic");
    await sleep(600);
    check((await ws(p, `return m.workspace.active()`)) === 1, "New → More → Mosaic opens a second mosaic");
    const begun = await p.eval(`(() => { const t = [...document.querySelectorAll('.workspace .pane')].filter((e) => e.getClientRects().length); return { tiles: t.length, greets: !!t[0]?.querySelector('.hero-title'), box: !!t[0]?.querySelector('.composer textarea'), x: !!t[0]?.querySelector('.head-close')?.getClientRects().length, words: document.querySelector('.workspace').innerText }; })()`);
    check(begun.tiles === 1 && begun.greets && begun.box, "it starts with a new chat's start page, ready to type", begun);
    check(!begun.x && !/mosaic|\btiles?\b/i.test(begun.words), "…and explains nothing", begun);
    check((await p.eval(`document.querySelectorAll('.topbar .ws-pill').length`)) === 2 && (await shown(p, '.topbar [aria-label="All mosaics"]')), "with two mosaics: their pills and All mosaics in the top bar");
    await p.shot(`${SHOTS}/simple-mosaic-desktop-${theme}.png`);
    await p.click(".topbar .tb-new-main");
    await p.waitFor(`document.querySelector('.pane.focused .composer textarea')`);
    check(await ws(p, `const c = m.workspace.panes[m.workspace.focused()].content; return m.workspace.order().length === 1 && c.type === 'chat' && c.sessionId === null`), "the top bar's New chat uses it, no second one opens");
    await ws(p, `m.switchWorkspace(0)`);
    await sleep(300);

    // The Bots section works before, during and after the first bot.
    await p.click(`.sidebar:not(.drawer) .sb-tab[id$="-bots"]`);
    await p.waitFor(`/^A bot is a helper/.test(document.querySelector('.sidebar .sb-none p')?.textContent ?? '')`);
    await store(p, `m.setState('bots', [{ id: 'bot_simple', name: 'Pip', handle: 'pip', role: 'Helps', avatar: '', color: '#7D9BE0', permission: 'default' }])`);
    await p.waitFor(`document.querySelector('.sidebar .brow .srow-title')?.textContent === 'Pip'`);
    check((await tabs(p)).join() === "Chats,Bots,More", "the first bot appears without changing the tabs", await tabs(p));
    const more = await p.eval(`[...document.querySelectorAll('.sidebar .sb-panel-add')].map((b) => [b.textContent.trim(), !!b.closest('.sb-panel-head')])`);
    check(JSON.stringify(more) === '[["New bot",true]]', "…and the one way to the next stands on top of its list", more);
    await store(p, `m.setState('bots', [])`);
    await sleep(300);
    const on = await p.eval(`document.querySelector('.sidebar .sb-tab[aria-selected="true"]')?.id.split('-').pop()`);
    check(on === "bots" && await p.eval(`!document.querySelector('.sidebar .brow') && /^A bot is a helper/.test(document.querySelector('.sidebar .sb-none p')?.textContent ?? '')`), "deleting the last bot leaves Bots selected with an empty list", on);

    // The collapsed sidebar: search, bots and Settings (New is in the top bar).
    await p.click('.sidebar .sb-top button[aria-label="Hide sidebar"]');
    await sleep(400);
    const rail = await p.eval(`[...document.querySelectorAll('.rail button')].map((b) => b.getAttribute('aria-label'))`);
    check(rail.includes("Search") && rail.includes("Settings") && !rail.some((l) => /New/.test(l ?? "")), "the collapsed sidebar: Search and Settings, no New buttons", rail);
    await p.click('.rail [aria-label="Show sidebar"]');
    await p.waitFor(`document.querySelector('.sidebar .sb-toggle')`);
    check(await shown(p, '.sidebar .sb-brand .logo') && !await shown(p, '.sidebar .sb-toggle .logo'), "reopened sidebar has a separate toggle beside the tiled logo");
    await p.key('b', 'KeyB', 2, 66);
    await p.waitFor(`document.querySelector('.rail')`);
    await p.key('b', 'KeyB', 2, 66);
    await p.waitFor(`document.querySelector('.sidebar .sb-toggle')`);
    check(await shown(p, '.sidebar .sb-toggle'), 'Ctrl+B hides and restores the sidebar');
    check(!p.errors.length, "no page errors (desktop)", p.errors);
    await p.close();

    // ── a folded phone ──────────────────────────────────────────────────────
    console.log(`— phone (${theme})`);
    await mock("/__mock/reset");
    await mock("/__mock/mosaics/reset");
    const q = await device();
    await q.viewport(344, 882, true, 2.625);
    await signIn(q, `Simple phone ${theme}`);
    await q.theme(theme);
    await sleep(600);
    await emptyAccount(q);
    await sleep(600);
    const head = await q.eval(`(() => { const h = [...document.querySelectorAll('.pane-head')].find((e) => { const r = e.getBoundingClientRect(); return r.width && r.left >= 0 && r.right <= innerWidth + 1; }); if (!h) return null; return [...h.querySelectorAll('button')].filter((b) => b.getClientRects().length).map((b) => b.getAttribute('aria-label') ?? b.className); })()`);
    check(head?.length === 3 && head[0] === "Open sidebar" && /options/.test(head[1]) && head[2] === "New chat", "the phone's header on its start page: ≡ · title ▾ · New chat (nothing to close)", head);
    const qn = await vis(q, ".pane-head .head-new");
    check(!!qn && 344 - qn.r < 16, "…New at the top right", qn);
    counts[`phone newcomer (${theme})`] = await controls(q);
    const voice = await q.eval(`document.querySelectorAll('.composer .voice-call').length`);
    check(voice === 1 && counts[`phone newcomer (${theme})`] - voice <= 11, "a newcomer's original phone controls stay within 11, plus exactly one voice conversation action", counts[`phone newcomer (${theme})`]);
    await q.shot(`${SHOTS}/simple-first-phone-${theme}.png`);
    await q.hold(qn.cx, qn.cy);
    await sleep(400);
    check(JSON.stringify(await menuLabels(q)) === JSON.stringify(["Chat", "Private chat", "Note", "Web view", "More"]), "held, it has the New menu of the computer", await menuLabels(q));
    const pop = await vis(q, ".menu-pop");
    check(!!pop && pop.r <= 344 && pop.h < 400 && (await q.eval(`!document.querySelector('.menu-pop').classList.contains('as-sheet')`)), "…a compact menu under it, not a big sheet", pop);
    await q.shot(`${SHOTS}/simple-new-menu-phone-${theme}.png`);
    await q.eval(`history.back()`);
    await sleep(400);
    // The drawer closes with a dedicated button. New chat stays in the tile header, what else there is to start is here too.
    const m = await vis(q, ".pane-head .head-menu");
    await q.tap(m.cx, m.cy);
    await sleep(500);
    check(await shown(q, '.drawer .sb-toggle[aria-label="Close sidebar"] svg') && !(await q.eval(`!!document.querySelector('.drawer .sb-new, .drawer .sb-private, .drawer .sb-ws')`)), "drawer has a visible close button without duplicate New chat or unnecessary rows");
    check((await tabs(q, ".drawer")).join() === "Chats,Bots,More", "the empty drawer also shows Chats, Bots and More", await tabs(q, ".drawer"));
    counts[`phone side menu (${theme})`] = await controls(q, ".drawer-panel");
    await q.shot(`${SHOTS}/simple-drawer-phone-${theme}.png`);
    const plus = await vis(q, ".drawer .sb-plus");
    check(!!plus && plus.w >= 43.5 && plus.h >= 43.5, "…over the list there is the way to everything else that can be started", plus);
    await q.tap(plus.cx, plus.cy);
    await sleep(400);
    check(JSON.stringify(await menuLabels(q)) === JSON.stringify(["Chat", "Private chat", "Note", "Web view", "More"]), "…the same menu", await menuLabels(q));
    await q.shot(`${SHOTS}/simple-drawer-new-phone-${theme}.png`);
    await q.eval(`history.back()`);
    await sleep(400);
    const close = await vis(q, '.drawer .sb-toggle');
    const priorPane = await ws(q, `return m.workspace.focused()`);
    await q.tap(close.cx, close.cy);
    await q.waitFor(`!document.querySelector('.drawer-layer.open')`);
    check(await shown(q, '.pane.focused .composer textarea') && priorPane === await ws(q, `return m.workspace.focused()`), "closing the drawer returns to the same tile");
    // Another mosaic starts with a new chat here too, ≡ and New at its top.
    await ws(q, `m.newWorkspace()`);
    await sleep(700);
    check((await shown(q, ".pane.focused .hero-title")) && (await shown(q, ".pane.focused .head-menu")) && (await shown(q, ".pane.focused .head-new")) && (await shown(q, ".pane.focused .composer textarea")), "another mosaic on a phone starts with a new chat, ≡ and New at its top");
    await q.shot(`${SHOTS}/simple-mosaic-phone-${theme}.png`);
    check(!q.errors.length, "no page errors (phone)", q.errors);
    await q.close();

    // ── an unfolded phone ─────────────────────────────────────────────────
    console.log(`— fold (${theme})`);
    await mock("/__mock/mosaics/reset");
    const f = await device();
    await f.viewport(673, 841, true, 2.625);
    await signIn(f, `Simple fold ${theme}`);
    await f.theme(theme);
    await sleep(800);
    check((await ws(f, `return m.workspace.mode()`)) === "dual" || (await ws(f, `return m.workspace.mode()`)) === "tile", "the unfolded Fold shows tiles beside each other");
    check((await shown(f, ".topbar .tb-new")) && !(await shown(f, ".pane-head .head-new")), "the Fold has New in its top bar (not in the tiles)");
    check(!(await f.eval(`!!document.querySelector('.tb-search')`)), "…and no top bar search");
    await f.shot(`${SHOTS}/simple-fold-${theme}.png`);
    check(!f.errors.length, "no page errors (Fold)", f.errors);
    await f.close();
  }
  console.log("controls on screen:", JSON.stringify(counts));
  finish();
});
