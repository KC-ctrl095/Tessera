// The frame around the chats. A phone: its start page instead of an empty mosaic, the sign on the menu button when
// another chat needs the person. An unfolded phone and a computer's narrow bar: the same sign on their way to the list.
// Half a window: one button for the mosaics, page marks that can be pressed. A computer: tabs that stand still under
// the mouse, a double click on a name, a branch beside its chat, a menu that keeps its side, one line for a shortened
// chat. ONLY=phone,away,half,computer runs some.
import { SHOTS, check, device, finish, mock, optionsPage, run, signIn, sleep, wsClient } from "./cdp.mjs";

const A = "ses_8c1f2a9d4e70", B = "ses_7d3a91e5c4b2", C = "ses_7a1c5e93b2d0", D = "ses_f01d7e2a9b31";
const q = JSON.stringify;
const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then((m) => { ${js} })`);
const shown = (p, sel) => p.eval(`[...document.querySelectorAll(${q(sel)})].some((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.left >= 0 && r.right <= innerWidth + 1 && getComputedStyle(e).visibility !== 'hidden'; })`);
const rects = (p, sel) => p.eval(`[...document.querySelectorAll(${q(sel)})].filter((e) => e.getClientRects().length).map((e) => { const r = e.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; })`);
const hover = async (p, x, y) => { await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }); await sleep(250); };
const double = async (p, x, y) => {
  await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  for (const clickCount of [1, 2]) for (const type of ["mousePressed", "mouseReleased"]) await p.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount });
  await sleep(450);
};
const mid = (r) => [(r.l + r.r) / 2, (r.t + r.b) / 2];
const start = async (name, w, h, touch, theme = "dark") => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const p = await device();
  await p.viewport(w, h, touch, touch ? 2 : 1);
  await signIn(p, name);
  await p.theme(theme);
  await sleep(500);
  return p;
};
const waiting = `document.documentElement.classList.contains('others-wait')`;
/** A scheduled task whose run stands and asks for a yes: its chat. */
const runWaits = async (p, c) => {
  // (One that failed has the square on its section as well: there is none here.)
  for (const j of (await c.rpc("list_jobs")).result.filter((j) => j.last_status === "error")) await c.rpc("delete_job", { id: j.id });
  const task = (await c.rpc("save_job", { job: { id: "", name: "Water the plants inside", schedule: "0 9 * * 3,6", prompt: "Say when the plants had water.", cwd: "/home/user/projects", enabled: true, permission: "ask" } })).result;
  const turn = (await c.rpc("run_job", { id: task.id })).result.id;
  await p.waitFor(`__mod('lib/store.ts').then((m) => m.state.sessions['${turn}']?.info.status === 'idle')`, 20000);
  await c.rpc("send", { session_id: turn, content: [{ type: "text", text: "deploy to staging" }], attachments: [] });
  await p.waitFor(waiting, 20000).catch(() => {});
  return turn;
};
const denied = async (c, chat) => c.rpc("respond_approval", { session_id: chat, request_id: (await c.rpc("get_session", { session_id: chat })).result.approvals[0].id, decision: "deny" });
const on = (part) => !process.env.ONLY || process.env.ONLY.split(",").includes(part);

async function phone(w, h, theme) {
  const tag = `${w}-${theme}`;
  console.log(`— phone ${tag}`);
  const p = await start(`Frame ${tag}`, w, h, true, theme), c = await wsClient(`Frame ${tag}`);
  const page = () => p.eval(`(() => { const m = document.querySelector('.main'), rows = [...m.querySelectorAll('.recent .recent-row')].filter((e) => e.getClientRects().length); return { greets: !!m.querySelector('.pane.focused .hero-title')?.getClientRects().length, box: !!m.querySelector('.pane.focused .composer textarea'), rows: rows.length, low: Math.min(...rows.map((r) => r.getBoundingClientRect().height)), ideas: m.querySelectorAll('.pane.focused .tips').length, art: m.querySelectorAll('.launcher, .hero canvas').length, x: !!m.querySelector('.pane.focused .head-close'), words: m.innerText }; })()`);
  const right = (s) => s.greets && s.box && s.rows === 5 && s.low >= 44 && !s.ideas && !s.art && !s.x && !/mosaic|\btiles?\b/i.test(s.words);
  let s = await page();
  check(right(s), `${tag}: the start page is a greeting, the message box and the last chats, each a finger high; no picture, no word about mosaics`, s);
  await p.shot(`${SHOTS}/frame-start-${tag}.png`);
  const box = (await rects(p, ".pane.focused .composer"))[0];
  // Its rows say when as the list does, and a bold name means what it means there: an answer nobody has read.
  const rowsNow = () => p.eval(`[...document.querySelectorAll('.pane.focused .recent-row')].map((r) => { const n = r.querySelector('.srow-title'); return { name: n.textContent, bold: +getComputedStyle(n).fontWeight, when: r.querySelector('.srow-meta')?.textContent ?? '', signs: r.querySelectorAll('.sq, .tess').length, words: r.querySelector('.state-words')?.textContent }; })`);
  let last = await rowsNow();
  check(last.length === 5 && last.every((r) => (r.signs ? !r.when && r.signs === 1 && !!r.words : !r.words && /^(\d{1,2}:\d\d [AP]M|Yesterday|[MTWFS][a-z]{2}|[A-Z][a-z]{2} \d{1,2}(, \d{4})?)$/.test(r.when))), `${tag}: each row says when something last happened there, all in one form, or has the list's one sign and what it is about`, last);
  const calm = last.find((r) => !r.signs && r.bold < 600)?.name;
  const which = await p.eval(`__mod('lib/store.ts').then((m) => Object.values(m.state.sessions).find((s) => s.info.title === ${q(calm)})?.info.id)`);
  await c.rpc("mock_inbox", { add: { title: calm, body: "Done.", kind: "finished", source: "chat", session_id: which } });
  await sleep(500);
  last = await rowsNow();
  const inList = await p.eval(`__mod('lib/ui.ts').then(async (u) => { u.setDrawerOpen(true); await new Promise((r) => setTimeout(r, 700)); const all = [...document.querySelectorAll('.drawer-layer.open .srow')].map((r) => { const t = r.querySelector('.srow-title'); return { name: t.textContent, bold: +getComputedStyle(t).fontWeight }; }); u.setDrawerOpen(false); await new Promise((r) => setTimeout(r, 500)); return all; })`);
  const both = last.filter((r) => inList.some((x) => x.name === r.name)).map((r) => ({ name: r.name, here: r.bold, list: inList.find((x) => x.name === r.name).bold }));
  check(last.find((r) => r.name === calm)?.bold >= 600 && both.length > 1 && both.every((b) => (b.here >= 600) === (b.list >= 600)), `${tag}: a name is bold there exactly while it is in the list`, { calm, both });
  // A chat from it, and its X: the start page again.
  const row = (await rects(p, ".recent .recent-row"))[0];
  await p.tap(...mid(row));
  await p.waitFor(`document.querySelector('.pane.focused .transcript')`);
  await sleep(500);
  const chatBox = (await rects(p, ".pane.focused .composer"))[0];
  check(Math.abs(box.l - chatBox.l) < 0.6 && Math.abs(box.r - chatBox.r) < 0.6, `${tag}: the message box has the same edges before the first message and after it`, { box, chatBox });
  await p.tap(...mid((await rects(p, ".pane.focused .head-close"))[0]));
  await p.waitFor(`document.querySelector('.pane.focused .hero-title')`, 4000).catch(() => {});
  await sleep(400);
  s = await page();
  check(right(s), `${tag}: with its last chat closed a phone shows the start page, never an empty mosaic`, s);
  // Another device opens a chat meanwhile: what I look at stays.
  const other = await device();
  await other.viewport(1440, 900, false, 1);
  await signIn(other, `Another ${tag}`);
  await sleep(700);
  await ws(other, `m.openSession('${D}', { beside: true })`);
  await sleep(1800);
  s = await page();
  check(s.greets && s.box, `${tag}: another device's chat doesn't take the start page away`, s);
  await other.close();

  // ── an old chat needs the person: the start page has it in the last one's place, and no row moves under a finger ──
  const names = async () => (await rowsNow()).map((r) => r.name), tops = async () => (await rects(p, ".pane.focused .recent-row")).map((r) => Math.round(r.t));
  const had = await names(), stood = await tops();
  const old = await p.eval(`__mod('lib/store.ts').then((m) => { const i = Object.values(m.state.sessions).map((s) => s.info).filter((i) => i.kind === 'chat' && !i.archived && !i.private && i.status === 'idle').sort((a, b) => a.updated_at - b.updated_at)[0]; return { id: i.id, title: i.title }; })`);
  await c.rpc("send", { session_id: old.id, content: [{ type: "text", text: "deploy to staging" }], attachments: [] });
  await p.waitFor(waiting, 20000).catch(() => {});
  await sleep(300);
  const top = { had, has: await names(), stood, stand: await tops() };
  check(!had.includes(old.title) && top.has.join() === [...had.slice(0, -1), old.title].join() && top.stand.length === stood.length && top.stand.every((t, i) => Math.abs(t - stood[i]) <= 1), `${tag}: an old chat that needs the person takes the last one's place on the start page, and nothing moves`, top);
  check((await rowsNow()).at(-1).words?.endsWith("?"), `${tag}: …and says what for`, await rowsNow());
  await p.shot(`${SHOTS}/frame-start-waits-${tag}.png`);
  // Drawn anew when five others have been at work since: it is still there, first.
  await p.eval(`__mod('lib/store.ts').then((m) => m.setState('sessions', '${old.id}', 'info', 'updated_at', 1))`);
  await p.tap(...mid((await rects(p, ".pane.focused .recent-row"))[2]));
  await p.waitFor(`document.querySelector('.pane.focused .transcript')`);
  await sleep(400);
  // (The chat the other device opened is still beside it.)
  for (let k = 0; k < 3 && !(await names()).length; k++) {
    await p.tap(...mid((await rects(p, ".pane.focused .head-close"))[0]));
    await sleep(700);
  }
  top.again = await names();
  check(top.again[0] === old.title && top.again.length === 5, `${tag}: however long ago it was at work, it is never left out`, top.again);
  await denied(c, old.id);
  await p.waitFor(`!${waiting}`, 20000).catch(() => {});

  // ── another chat needs the person: one small sign on the menu button ──
  const mark = () => p.eval(`(() => { const s = getComputedStyle([...document.querySelectorAll('.pane .head-menu')].find((e) => { const r = e.getBoundingClientRect(); return r.width && r.left >= 0 && r.right <= innerWidth; }), '::after'); return { on: s.content !== 'none' && s.display !== 'none', color: s.backgroundColor, w: parseFloat(s.width) }; })()`);
  const quiet = await mark();
  const id = (await c.rpc("create_session", { title: "Backup plan" })).result.id;
  await c.rpc("send", { session_id: id, content: [{ type: "text", text: "deploy to staging" }], attachments: [] });
  const waits = await p.waitFor(waiting, 20000).then(() => true, () => false);
  const loud = await mark();
  check(waits && loud.on && loud.w <= 10 && (!quiet.on || quiet.color !== loud.color), `${tag}: another chat that needs the person is one small sign on the menu button`, { quiet, loud });
  await p.shot(`${SHOTS}/frame-sign-${tag}.png`, { x: 0, y: 0, width: w, height: 90 });
  await ws(p, `m.openSession('${id}', { pane: m.workspace.focused() })`);
  await sleep(700);
  check(!(await p.eval(waiting)), `${tag}: on the screen it says so itself, and the sign is gone`);

  // ── the drawer: one left edge, one right edge ──
  await p.tap(...mid((await rects(p, ".pane.focused .head-menu"))[0]));
  await p.waitFor(`document.querySelector('.drawer-layer.open .sb-ws')`, 4000).catch(() => {});
  await sleep(500);
  const edge = await p.eval(`(() => { const d = document.querySelector('.drawer-layer.open'); if (!d?.querySelector('.sb-ws')) return null; const ink = (e) => { const r = document.createRange(); r.selectNodeContents(e); return r.getBoundingClientRect(); }; const tabs = [...d.querySelectorAll('.sb-tab-label')].map((e) => ink(e)); return { field: d.querySelector('.sb-search').getBoundingClientRect().toJSON(), all: d.querySelector('.sb-ws-all').getBoundingClientRect().right, tabs: tabs.map((r) => Math.round(r.top * 10) / 10) }; })()`);
  if (edge) check(Math.abs(edge.all - edge.field.right) <= 1.5 && new Set(edge.tabs).size === 1, `${tag}: in the drawer “All” ends where the search ends, and Chats, Bots and More stand on one line`, edge);
  // The row whose menu is open lights up, and no box in it.
  const row2 = `document.querySelectorAll('.drawer-layer.open .srow')[1]`;
  const light = () => p.eval(`(() => { const r = ${row2}, b = r.querySelector('.srow-more'); return { row: getComputedStyle(r).backgroundColor, dots: getComputedStyle(b).backgroundColor, says: b.getAttribute('aria-expanded') }; })()`);
  const dim = await light();
  const dots = await p.eval(`(() => { const r = ${row2}.querySelector('.srow-more').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
  await p.tap(...dots);
  await p.waitFor(`document.querySelector('.menu-pop .menu-item')`, 4000).catch(() => {});
  await sleep(300);
  const lit = await light();
  check(lit.row !== dim.row && lit.dots === dim.dots && lit.says === "true", `${tag}: the row whose menu is open lights up as a whole`, { dim, lit });
  await p.eval(`history.back()`);
  await sleep(500);
  check(q(await light()) === q(dim) && (await shown(p, ".drawer-layer.open .srow")), `${tag}: …and rests again when Back has closed the menu, over the list that is still there`, await light());

  // ── a scheduled task's run waits: like every question it stands on top of the chats, and seen from another list one tab has its sign ──
  await denied(c, id);
  const turn = await runWaits(p, c);
  if (!(await shown(p, ".drawer-layer.open .sb-more"))) await p.tap(...mid((await rects(p, ".pane.focused .head-menu"))[0]));
  await p.waitFor(`document.querySelector('.drawer-layer.open .sb-more')`, 4000).catch(() => {});
  await sleep(500);
  const trail = { chats: await shown(p, '.drawer-layer.open .sb-tab[id$="-chats"] .sq-approval'), top: await p.eval(`document.querySelector('.drawer-layer.open .srow .srow-title')?.textContent`), more: await shown(p, ".drawer-layer.open .sb-more .sq-approval") };
  await p.tap(...mid((await rects(p, ".drawer-layer.open .sb-more"))[0]));
  await sleep(400);
  const part = `[...document.querySelectorAll('.drawer-layer.open .sb-more-menu .sb-tab')].find((e) => e.textContent.includes('Scheduled'))`;
  trail.section = await p.eval(`!!(${part})?.querySelector('.sq-approval')`);
  await p.eval(`(${part}).click()`);
  await sleep(200);
  trail.beside = await shown(p, '.drawer-layer.open .sb-tab[id$="-chats"] .sq-approval');
  const line = `[...document.querySelectorAll('.drawer-layer.open .ux-job-row')].find((e) => e.textContent.includes('Water the plants'))`;
  await p.waitFor(line, 8000).catch(() => {});
  await sleep(400);
  trail.row = await p.eval(`(() => { const r = ${line}, n = r?.querySelector('.srow-title'); return !!r?.querySelector('.state-line[data-state="needs"] .sq-approval') && r.querySelector('.state-words').textContent.length > 3 && /\\d:\\d\\d [AP]M$/.test(r.querySelector('.srow-meta').textContent) && n.scrollWidth <= n.clientWidth + 1; })()`);
  await p.shot(`${SHOTS}/frame-task-${tag}.png`);
  check(!trail.chats && trail.beside && trail.top === "Water the plants inside" && !trail.more && !trail.section && trail.row, `${tag}: a scheduled task that needs the person stands on top of the chats, whose tab alone has the sign once another list is open; in Scheduled its row has it, beside its whole name`, trail);
  await p.eval(`(${line}).querySelector('.srow-main').click()`);
  await sleep(900);
  const stands = await p.eval(`__mod('lib/workspace.ts').then((m) => ({ chat: m.workspace.panes[m.workspace.focused()]?.content?.sessionId, drawer: !!document.querySelector('.drawer-layer.open'), sign: ${waiting} }))`);
  check(stands.chat === turn && !stands.drawer && !stands.sign, `${tag}: …pressing the row leads to what it asks, and nothing else waits`, stands);
  check(!p.errors.length, `${tag}: no errors`, p.errors);
  c.close();
  await p.close();
}

/** Neither an unfolded phone nor a computer's narrow bar shows the list of chats: the way to it has the list's sign. */
async function away(w, h, touch, theme) {
  const tag = `${touch ? "opened Fold" : "narrow bar"} ${theme}`;
  console.log(`— ${tag}`);
  const p = await start(`Frame ${tag}`, w, h, touch, theme), c = await wsClient(`Frame ${tag}`);
  if (!touch) await p.eval(`__mod('lib/prefs.ts').then((m) => m.setPrefs('sidebarCollapsed', true))`);
  const way = `document.querySelector(${q(touch ? '.topbar [aria-label="Open sidebar"]' : '.rail [aria-label="Show sidebar"]')})`;
  await p.waitFor(way, 5000);
  const form = `const form = (s) => [s.backgroundColor, s.width, s.height, s.borderRadius].join(' ')`;
  const sign = () => p.eval(`(() => { ${form}; const s = getComputedStyle(${way}, '::after'); return s.content === 'none' || s.display === 'none' ? null : form(s); })()`);
  await c.rpc("mock_inbox", { add: { title: "Backups", body: "Done.", kind: "finished", source: "chat", session_id: B } });
  const heard = await p.waitFor(`document.documentElement.classList.contains('inbox-news')`, 5000).then(() => true, () => false);
  await sleep(300);
  const news = await sign();
  const id = (await c.rpc("create_session", { title: "Backup plan" })).result.id;
  await c.rpc("send", { session_id: id, content: [{ type: "text", text: "deploy to staging" }], attachments: [] });
  await p.waitFor(waiting, 20000).catch(() => {});
  const waits = await sign();
  await p.shot(`${SHOTS}/frame-way-${touch ? "fold" : "bar"}-${theme}.png`, { x: 0, y: 0, width: 460, height: 90 });
  await ws(p, `m.switchWorkspace(1); m.openSession('${id}', { pane: m.workspace.focused() }); m.switchWorkspace(0)`);
  const tab = `document.querySelector('.topbar .ws-pill[data-ws="1"] .sq-approval')`;
  await p.waitFor(tab, 6000).catch(() => {});
  await sleep(300);
  const told = await p.eval(`(() => { ${form}; const e = ${tab}; return e && form(getComputedStyle(e)); })()`), then = await sign();
  check(heard && news === null && waits !== null && waits === told && then === null, `${tag}: a chat that waits and is open nowhere has the list's sign on the way there; once its mosaic's tab has it, only that; mere news is the bell's`, { heard, news, waits, told, then });
  if (!touch) {
    // The key for the next chat that needs the person finds a scheduled task's run too.
    await denied(c, id);
    const turn = await runWaits(p, c), before = await sign();
    await p.key("u", "KeyU", 1, 85);
    await sleep(800);
    const at = await ws(p, `return m.workspace.panes[m.workspace.focused()]?.content?.sessionId ?? null`);
    check(before === waits && at === turn && (await sign()) === null, `${tag}: a scheduled task's run that waits has the same sign, and Alt U leads to it`, { before, at, turn });
  }
  check(!p.errors.length, `${tag}: no errors`, p.errors);
  c.close();
  await p.close();
}

async function half() {
  console.log("— half a window");
  const p = await start("Frame half", 800, 900, false);
  await ws(p, `m.openSession('${A}', { pane: m.workspace.focused() }); m.openSession('${B}', { beside: true }); m.openSession('${C}', { beside: true }); m.setMosaicName(0, 'Kitchen'); m.switchWorkspace(1); m.openSession('${D}'); m.setMosaicName(1, 'Garden'); m.switchWorkspace(0); m.focusPane(m.workspace.order()[0])`);
  await sleep(700);
  const bar = await p.eval(`({ picks: [...document.querySelectorAll('.topbar .ws-pick')].map((e) => e.textContent), tabs: document.querySelectorAll('.topbar .mosaic-tabs, .topbar .tb-mosaics').length })`);
  check(bar.picks.join() === "Kitchen" && !bar.tabs, "half a window has one button with the mosaic's name instead of tabs", bar);
  await p.shot(`${SHOTS}/frame-half.png`, { x: 0, y: 0, width: 800, height: 120 });
  // The marks: big enough for a mouse, named, and each leads to its tile.
  const marks = await rects(p, ".topbar > .ws-dots button");
  check(marks.length === 3 && marks.every((m) => m.w >= 20 && m.h >= 24), "the page marks are big enough to press", marks);
  const last = await p.eval(`(() => { const b = [...document.querySelectorAll('.topbar > .ws-dots button')].at(-1); return { name: b.ariaLabel, on: b.classList.contains('on') }; })()`);
  await p.mouse(...mid(marks[2]));
  await sleep(700);
  const now = await ws(p, `return { i: m.workspace.order().indexOf(m.workspace.focused()) }`);
  const title = await p.eval(`document.querySelector('.pane.focused .title-text').textContent`);
  check(!last.on && now.i === 2 && title === last.name && (await shown(p, ".pane.focused .composer")), "a mark says which chat it stands for and leads to it", { last, now, title });
  await p.click(".topbar .ws-pick");
  await p.waitFor(`document.querySelector('.menu-pop .menu-item')`, 4000);
  await sleep(250);
  await p.shot(`${SHOTS}/frame-half-list.png`);
  const list = await p.eval(`[...document.querySelectorAll('.menu-pop .menu-item')].map((e) => ({ name: e.querySelector('.menu-label').textContent, on: e.getAttribute('aria-checked') ?? !!e.querySelector('.menu-check') }))`);
  check(list.map((x) => x.name).join() === "Kitchen,Garden,All mosaics" && String(list[0].on) === "true", "its list has the mosaics by name, the one on the screen marked, and all of them", list);
  await p.clickText(".menu-pop .menu-item", "Garden");
  await sleep(500);
  check((await ws(p, `return m.workspace.active()`)) === 1 && (await p.eval(`document.querySelector('.topbar .ws-pick').textContent`)) === "Garden", "picking one goes there");
  check(!p.errors.length, "half a window: no errors", p.errors);
  await p.close();
}

async function computer() {
  console.log("— computer");
  const p = await start("Frame computer", 1440, 900, false), c = await wsClient("Frame computer");
  const names = ["Kitchen", "Garden", "Summer house"];
  await ws(p, `m.openSession('${A}', { pane: m.workspace.focused() }); m.openSession('${B}', { beside: true }); ${names.map((n, i) => `if (${i}) { m.switchWorkspace(${i}); m.openSession('${[A, C, D][i]}'); } m.setMosaicName(${i}, ${q(n)});`).join(" ")} m.switchWorkspace(0)`);
  await sleep(700);
  // ── tabs under the mouse ──
  const pills = () => rects(p, ".topbar .ws-pill");
  const calm = await pills();
  for (const i of [0, 1, 2]) {
    await hover(p, ...mid(calm[i]));
    const over = await pills();
    const x = await p.eval(`(() => { const t = document.querySelector('.topbar .ws-pill[data-ws="${i}"]'), d = t.querySelector('.ws-del'), r = d.getBoundingClientRect(), o = t.getBoundingClientRect(), n = document.createRange(); n.selectNodeContents(t.querySelector('.ws-num')); const s = getComputedStyle(d); return { seen: s.visibility !== 'hidden' && +s.opacity > 0.5 && s.display !== 'none', inside: r.left >= o.left && r.right <= o.right + 0.5 && r.top >= o.top && r.bottom <= o.bottom, free: n.getBoundingClientRect().right <= r.left + 0.5 }; })()`);
    check(q(over) === q(calm) && x.seen && x.inside && x.free, `pointing at the tab “${names[i]}” moves nothing: its X stands inside, clear of the name`, { x, calm, over });
  }
  await p.shot(`${SHOTS}/frame-tabs.png`, { x: 0, y: 0, width: 720, height: 90 });
  await hover(p, 700, 500);
  // ── F2 and a double click rename, on the tab and on the page of all mosaics ──
  const asked = () => p.eval(`document.querySelector('.modal input')?.value ?? null`);
  const shut = async () => { await p.key("Escape", "Escape", 0, 27); await p.waitFor(`!document.querySelector('.modal input')`, 3000).catch(() => {}); await sleep(200); };
  await double(p, ...mid(calm[1]));
  check((await asked()) === "Garden", "a double click on a tab renames its mosaic", await asked());
  await shut();
  await p.eval(`document.querySelector('.topbar .ws-pill[data-ws="2"]').focus()`);
  await p.key("F2", "F2", 0, 113);
  await sleep(300);
  check((await asked()) === "Summer house", "…so does F2", await asked());
  await shut();
  // ── a mosaic with nothing in it is a new chat's start page ──
  await ws(p, `m.switchWorkspace(4)`);
  await p.waitFor(`document.querySelector('.pane.focused .hero-title')`, 6000);
  await sleep(300);
  const begin = await p.eval(`(() => { const t = [...document.querySelectorAll('.workspace .pane')].filter((e) => e.getClientRects().length), r = t[0].getBoundingClientRect(), a = document.querySelector('.workspace').getBoundingClientRect(); return { tiles: t.length, fills: r.width > a.width - 20 && r.height > a.height - 20, box: !!t[0].querySelector('.composer textarea'), x: !!t[0].querySelector('.head-close')?.getClientRects().length, words: document.querySelector('.workspace').innerText }; })()`);
  check(begin.tiles === 1 && begin.fills && begin.box && !begin.x && !/mosaic|\btiles?\b/i.test(begin.words), "a mosaic with nothing in it is a new chat's start page over the whole width: a greeting and the message box, nothing to close, no word about mosaics", begin);
  await p.shot(`${SHOTS}/frame-empty.png`);
  await ws(p, `m.switchWorkspace(0)`);
  await p.click(`.topbar .tb-mosaics`);
  await p.waitFor(`document.querySelector('.mosaics-page .mz-card')`, 6000);
  await sleep(500);
  const head = await p.eval(`(() => { const g = document.querySelector('.mosaics-page'), cards = [...g.querySelectorAll('.mz-card')], calm = getComputedStyle(cards[1]); return { title: g.querySelector('.overview-name').textContent, n: g.querySelector('.overview-num').textContent, fresh: [...g.querySelectorAll('button')].filter((b) => /New mosaic/.test(b.textContent)).length, keys: /F2|Esc|Enter|arrow/i.test(g.innerText), names: cards.map((e) => e.querySelector('.mz-name').textContent), current: cards.map((e) => e.classList.contains('current')) }; })()`);
  check(head.title === "All mosaics" && head.n === "3" && head.fresh === 1 && !head.keys && head.names.join() === names.join() && head.current.join() === "true,false,false", "all mosaics: a title, a quiet count, one way to make a new one, no line of keys", head);
  await hover(p, 5, 895);
  const look = await p.eval(`[...document.querySelectorAll('.mosaics-page .mz-card')].map((e) => { const s = getComputedStyle(e); return [s.boxShadow, s.outlineStyle, s.backgroundColor, s.borderColor].join('|'); })`);
  const said = await p.eval(`/on screen/i.test(document.querySelector('.mosaics-page').innerText)`);
  check(look[0] !== look[1] && look[1] === look[2] && !said, "one mark for the one on the screen, and nothing on the others", { look, said });
  await p.shot(`${SHOTS}/frame-mosaics.png`);
  const nameAt = mid((await rects(p, ".mosaics-page .mz-name"))[1]);
  await double(p, ...nameAt);
  check((await asked()) === "Garden" && (await shown(p, ".mosaics-page")), "there a double click on a name renames it, the page stays", await asked());
  await shut();
  await p.key("F2", "F2", 0, 113);
  await sleep(300);
  check(names.includes(await asked()), "…so does F2 for the chosen one", await asked());
  await shut();
  await p.key("Escape", "Escape", 0, 27);
  await sleep(400);

  // ── a tile's header ──
  const max = () => ws(p, `return m.workspace.maximized() ?? null`);
  const [first, second] = await ws(p, `return m.workspace.order()`);
  const titleAt = async (id) => mid((await rects(p, `[data-pane-id="${id}"] .title-text`))[0]);
  await double(p, ...(await titleAt(first)));
  check((await max()) === first && !(await p.eval(`!!document.querySelector('.tile-opts')`)), "a double click on a tile's name maximizes it, and opens nothing", await max());
  await double(p, ...(await titleAt(first)));
  check((await max()) === null, "…and another one puts it back", await max());
  // ── its menu keeps its side and its place while its pages come and go ──
  await p.click(`[data-pane-id="${first}"] .opts-btn`);
  await p.waitFor(`document.querySelector('.tile-opts:not(.tile-opts-loading) [data-page="room"]')`, 8000);
  await sleep(350);
  const spot = async () => (await rects(p, ".pop-options"))[0];
  const list = await spot(), button = (await rects(p, `[data-pane-id="${first}"] .opts-btn`))[0];
  await optionsPage(p, "room");
  const small = await spot();
  await p.click(".tile-opts .opt-back");
  await sleep(250);
  await optionsPage(p, "settings");
  const large = await spot();
  check(list.t >= button.b && [small, large].every((r) => Math.abs(r.h - list.h) > 8 && Math.abs(r.t - list.t) < 0.6 && Math.abs(r.r - list.r) < 0.6), "the menu opens downwards and its pages stay where it is", { button, list, small, large });
  await p.key("Escape", "Escape", 0, 27);
  await sleep(300);
  // ── a branch stands beside its chat ──
  await p.click(`[data-pane-id="${first}"] .opts-btn`);
  await p.waitFor(`document.querySelector('.tile-opts:not(.tile-opts-loading) .act-btn')`, 8000);
  await sleep(250);
  await p.clickText(".tile-opts .act-btn", "Branch");
  await p.waitFor(`__mod('lib/workspace.ts').then((m) => m.workspace.order().length === 3)`, 8000);
  await sleep(500);
  const row = await ws(p, `const g = m.workspace.geometry().panes; return m.workspace.order().map((id) => ({ id, sid: m.workspace.panes[id].content.sessionId, r: g.get(id) }))`);
  const branch = row.find((x) => x.id !== first && x.id !== second), from = row.find((x) => x.id === first).r, to = branch.r;
  const touches = Math.abs(from.x + from.w - to.x) < 0.01 && Math.abs(from.y - to.y) < 0.01 || Math.abs(from.y + from.h - to.y) < 0.01 && Math.abs(from.x - to.x) < 0.01;
  check(row.indexOf(branch) === row.findIndex((x) => x.id === first) + 1 && touches, "a branch opens beside the chat it came from, not at the end", row);
  await ws(p, `m.closePane('${branch.id}')`);
  await sleep(500);

  // ── a shortened chat: one line, opened in place; the reader's place holds ──
  const long = (await c.rpc("mock_session", { title: "Long talk", tokens: 215_000, entries: Array.from({ length: 24 }, (_, i) => ({ kind: i % 2 ? "assistant" : "user", text: `Part ${i + 1}. ` + "Some words about the garden and what grows there. ".repeat(6) })) })).result.id;
  await ws(p, `m.openSession('${long}', { pane: '${first}' }); m.focusPane('${first}')`);
  await p.waitFor(`document.querySelector('.pane.focused .transcript')?.innerText.includes('Part 24')`, 8000);
  await sleep(700);
  const view = `document.querySelector('.pane.focused .transcript')`;
  await p.eval(`(() => { const t = ${view}; t.focus(); t.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true })); t.scrollTop = Math.round(t.scrollHeight * 0.4); })()`);
  await sleep(500);
  const place = () => p.eval(`(() => { const t = ${view}, top = t.getBoundingClientRect().top; const e = [...t.querySelectorAll('.msg-user')].find((x) => x.getBoundingClientRect().bottom > top + 20); return { words: e.textContent.slice(0, 9), y: Math.round(e.getBoundingClientRect().top - top) }; })()`);
  const read = await place();
  await p.click(`.pane.focused .opts-btn`);
  await p.waitFor(`document.querySelector('.tile-opts:not(.tile-opts-loading) .opt-do')`, 8000);
  await sleep(250);
  await p.shot(`${SHOTS}/frame-nearly-full.png`);
  await p.click(".tile-opts .opt-do");
  await p.waitFor(`__mod('lib/store.ts').then((m) => m.state.sessions['${long}'].info.context.compactions > 0 && m.state.sessions['${long}'].info.status === 'idle')`, 10000);
  await sleep(700);
  check(q(await place()) === q(read), "“Make room” leaves the chat where it was being read", { read, now: await place() });
  await p.eval(`(() => { const t = ${view}; t.scrollTop = t.scrollHeight; })()`);
  await sleep(500);
  const note = () => p.eval(`(() => { const e = document.querySelector('.pane.focused .compaction'); if (!e) return null; const h = e.querySelector('.compaction-head'); return { head: h.innerText.trim(), line: h.getBoundingClientRect().height, open: h.getAttribute('aria-expanded'), body: e.querySelector('.compaction-body')?.innerText ?? '' }; })()`);
  let n = await note();
  check(n?.head === "Older part shortened, nothing deleted" && n.open === "false" && n.line < 40 && !n.body, "the chat says it in one line, without numbers", n);
  await p.shot(`${SHOTS}/frame-shortened.png`);
  await p.click(".pane.focused .compaction-head");
  await sleep(400);
  n = await note();
  check(n.open === "true" && /tokens before, .* after/.test(n.body), "…that opens to what was kept and the numbers", n);

  // ── low tiles, dividers and a note beside chats ──
  await ws(p, `m.switchWorkspace(3); m.newChat(); const chat = (id, by, zone) => m.openPane({ type: 'chat', sessionId: id }, by, zone); const first = m.workspace.focused(); const second = chat('${A}', first, 'right'); chat('${B}', second, 'bottom'); chat('${D}', first, 'bottom')`);
  await p.viewport(1440, 620, false, 1);
  await sleep(900);
  const low = await p.eval(`(() => { const t = document.querySelector('.hero .hero-title, .hero .hero-sub'); const h = [...document.querySelectorAll('.hero')].find((e) => e.getClientRects().length); if (!h) return null; const words = [...h.querySelectorAll('.hero-title, .hero-sub')].filter((e) => e.getClientRects().length).at(-1)?.getBoundingClientRect(); return { h: h.closest('.pane').offsetHeight, gap: h.querySelector('.composer').getBoundingClientRect().top - (words?.bottom ?? 0) }; })()`);
  check(!!low && low.gap >= 10, "in a low tile the greeting keeps its distance from the box", low);
  const lines = await p.eval(`[...document.querySelectorAll('.divider')].map((e) => { const r = e.getBoundingClientRect(); return { v: e.classList.contains('v'), l: r.left, t: r.top, r: r.right, b: r.bottom }; })`);
  const cross = lines.some((a, i) => lines.some((b, k) => k > i && a.v !== b.v && a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b));
  check(lines.length >= 2 && !cross, "dividers end before the next one: nothing to grab twice at a crossing", lines);
  await p.shot(`${SHOTS}/frame-low.png`);
  await p.viewport(1440, 900, false, 1);
  const made = (await c.rpc("save_note", { title: "Plants to buy", content: "Two tomatoes" })).result;
  await p.eval(`__mod('lib/notes.ts').then((m) => m.openNote(${q(made.id)}, { beside: true }))`);
  await p.waitFor(`document.querySelector('.note-tile .note-title')?.value === 'Plants to buy'`, 8000).catch(() => {});
  await sleep(500);
  const heads = await p.eval(`(() => { const high = (e) => e.getBoundingClientRect().height, n = document.querySelector('.note-tile .pane-head'), shown = (e) => !!e && +getComputedStyle(e).opacity > 0.05 && getComputedStyle(e).visibility !== 'hidden'; return n && { note: high(n), chats: [...document.querySelectorAll('.chat .pane-head')].filter((e) => e.getClientRects().length).map(high), second: !!n.querySelector('.head-sub'), name: [...n.querySelectorAll('.title-static, .title-menu .title-text')].filter(shown).map((e) => e.textContent.trim()) }; })()`);
  check(!!heads && heads.chats.length > 0 && heads.chats.every((h) => Math.abs(h - heads.note) < 1) && !heads.second && heads.name.join() === "Plants to buy", "a note's header is as high as a chat's beside it and says the note's name", heads);
  check(!p.errors.length, "computer: no errors", p.errors);
  c.close();
  await p.close();
}

run(async () => {
  if (on("phone")) for (const [w, h, theme] of [[344, 882, "dark"], [412, 915, "light"]]) await phone(w, h, theme);
  if (on("away")) {
    await away(693, 769, true, "dark");
    await away(1440, 900, false, "light");
  }
  if (on("half")) await half();
  if (on("computer")) await computer();
  finish();
});
