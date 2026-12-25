// Which chat is which, and which of them needs the person: the list, the signs on its tabs, the bell, the mosaics by
// their names and the search, with a whole evening in it, on a computer and a phone, unfolded and folded.
// (What a chat's line says in each of its states: chat-now.mjs. The bell's own list: notification-inbox.mjs.)
import { SHOTS, check, device, finish, mock, run, sidebarPick, signIn, sleep, wsClient, zoneAt } from "./cdp.mjs";

const MIN = 60_000, HOUR = 60 * MIN, q = JSON.stringify, FORGE = "bot_forge1";
/** What the clock says where the person is, so that "Yesterday" is yesterday at any hour. */
const NOW = 14;
const CLOCK = /^\d{1,2}:\d\d [AP]M$/, DAY = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun|[A-Z][a-z]{2} \d{1,2}(, \d{4})?)$/;
const DOT = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
/** What waits for the person, the longest first: one in the archive, one of a bot and a scheduled run among them. */
const WAITS = ["Old garage plan", "Trip to Lisbon", "Water the plants inside", "Clean up the backup disk", "Release notes"];
const LONG = "Which heat pump fits an old house with thin walls and small radiators best";

async function evening(name) {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const c = await wsClient(name), ids = {}, T = Date.now(), midnight = T - NOW * HOUR - (T % HOUR);
  const rpc = async (method, params) => { const r = await c.rpc(method, params); if (r.error) throw new Error(`${method}: ${q(r.error)}`); return r.result; };
  const need = (kind, what, ago) => ({ kind, what, since: T - ago });
  const make = async (title, state, { entries, pinned, ...more } = {}) => {
    const s = await (entries ? rpc("mock_session", { title, entries }) : rpc("create_session", { title, ...more }));
    ids[title] = s.id;
    await rpc("update_session", { session_id: s.id, title, ...(pinned ? { pinned } : {}) });
    if (state) await rpc("mock_state", { session_id: s.id, ...state });
  };
  const asks = (...needs) => ({ status: "awaiting_approval", says: { needs } });
  const works = (doing, ago, more = {}) => ({ status: "running", says: { doing, since: T - ago, ...more } });
  const weeks = Array.from({ length: 16 }, (_, i) => [{ kind: "user", text: `And in week ${i + 1}?` }, { kind: "assistant", text: `**Keep them warm.** In week ${i + 1} it is ${20 + i} degrees. ${"The leaves tell when it is too much. ".repeat(4)}` }]).flat();
  await make("Book list", { updated_at: midnight - 2.6 * HOUR });
  await make("Birthday cake", { updated_at: midnight - 64 * HOUR });
  await make("Plants for the shade", { updated_at: midnight - 26 * 24 * HOUR });
  await make("Tomato seedlings", null, { entries: weeks });
  await make("Photo album of the trip", { status: "idle", says: { done: { at: T - 9 * MIN, took: 340_000, far: [2, 5] } } });
  await make("Kitchen lights", { status: "idle", says: { done: { at: T - 2 * MIN, took: 134_000 } } });
  await make("Garage door sensor", { status: "error", says: { stopped: "Gemma 4 can't be reached", helps: "Try again" } });
  await make("Compare insurance offers", works("Reading the second offer", 8.5 * MIN));
  await make("Quarterly report", works("Comparing the numbers of all twelve regions with last year's", HOUR + 5.5 * MIN));
  await make("Refactor the session store", works("Moving the old files over", 12.5 * MIN, { far: [3, 7] }));
  await make(LONG, works("Reading three offers", 3 * MIN));
  await make("Clean up the backup disk", asks(need("approval", "Delete 2 folders?", 4.5 * MIN), need("question", "Which disk first?", MIN)));
  await make("Trip to Lisbon", asks(need("question", "The quiet hotel by the river or the one near the station?", 12 * MIN)));
  await make("Release notes", asks(need("approval", "Run the tests?", 2.2 * MIN)), { bot_id: FORGE });
  await make("Old garage plan", asks(need("approval", "Send it to the builder?", 33 * MIN)));
  await rpc("update_session", { session_id: ids["Old garage plan"], archived: true });
  await make("Weekly plan", null, { pinned: true });
  for (const j of await rpc("list_jobs")) await rpc("delete_job", { id: j.id });
  const job = await rpc("save_job", { job: { id: "", name: "Water the plants inside", schedule: "0 9 * * 3,6", prompt: "Say when the plants had water.", cwd: "/home/user/projects", enabled: true, permission: "ask" } });
  ids[job.name] = (await rpc("run_job", { id: job.id })).id;
  for (let i = 0; i < 60 && (await rpc("get_session", { session_id: ids[job.name] })).info.status !== "idle"; i++) await sleep(300);
  await rpc("mock_state", { session_id: ids[job.name], ...asks(need("approval", "Turn on the pump?", 6 * MIN)) });
  const photo = (name) => ({ name, mime: "image/png", data: DOT, width: 480, height: 360 });
  await mock("/__mock/draw-chat", { title: "Balcony", turns: [{ q: "Are these ready to pick?", sent: [photo("IMG_20260101_120000.jpg")], answer: "The two on the left are." }] });
  await sleep(20);
  await mock("/__mock/draw-chat", { title: "Paint for the kitchen", turns: [{ q: "And the kitchen photo for the painter", sent: [photo("kitchen.jpg")], answer: "Good." }] });
  for (const t of ["Kitchen lights"]) await rpc("mock_inbox", { add: { title: t, body: "Done.", says: "Done.", kind: "finished", source: "chat", session_id: ids[t] } });
  for (const t of ["Trip to Lisbon", "Clean up the backup disk", "Release notes"]) await rpc("mock_inbox", { waits: ids[t] });
  return { rpc, ids, need, asks, works, make, close: () => c.close() };
}

/** The list as it stands, from top to bottom: headings, and what each row says. */
const LIST = (side) => `[...document.querySelectorAll('${side} .sb-scroll :is(.vsub, .srow-chat)')].map((e) => [e.getBoundingClientRect().top, e]).sort((a, b) => a[0] - b[0]).map(([, e]) => {
  const text = (s) => e.querySelector(s)?.textContent ?? '', cs = getComputedStyle(e);
  return e.matches('.vsub') ? { sub: e.firstChild.textContent.trim(), looks: [cs.fontSize, cs.fontWeight, cs.color].join() } : { name: text('.srow-title'), meta: text('.srow-meta'), kind: e.querySelector('.state-line')?.dataset.state ?? '', words: text('.state-words'), since: text('.state-since') };
})`;

run(async () => {
  for (const [shape, w, h] of [["desktop", 1440, 900], ["fold", 693, 769], ["cover", 344, 882]]) {
    if (process.env.ONLY && !process.env.ONLY.split(",").includes(shape)) continue;
    const touch = shape !== "desktop", { rpc, ids, need, asks, works, make, close } = await evening(`Names ${shape}`), p = await device();
    await p.viewport(w, h, touch, touch ? 2 : 1);
    await p.send("Emulation.setTimezoneOverride", { timezoneId: zoneAt(NOW) });
    await signIn(p, `Names ${shape}`);
    await p.theme(shape === "fold" ? "light" : "dark");
    const mod = (file, js) => p.eval(`__mod('lib/${file}.ts').then((m) => { ${js} })`), ws = (js) => mod("workspace", js);
    const shot = (name) => p.shot(`${SHOTS}/names-${shape}-${name}.png`);
    const until = (expr, ms = 6000) => p.waitFor(expr, ms).then(() => true, () => false);
    /** One part after the other: what can't be done is a failure, and the next one goes on. */
    const part = async (what, f) => { try { await f(); } catch (e) { check(false, `${shape}: ${what}`, String(e.message ?? e).slice(0, 400)); await shot(`zz-${what.split(" ").slice(0, 3).join("-")}`).catch(() => {}); } };
    const side = touch ? ".drawer-layer.open .sidebar" : ".sidebar:not(.drawer)";
    const drawer = async (on = true) => { if (touch) { await mod("ui", `m.setDrawerOpen(${on})`); await until(on ? `document.querySelector('.drawer-layer.open') && new DOMMatrixReadOnly(getComputedStyle(document.querySelector('.drawer-panel')).transform).m41 === 0` : `!document.querySelector('.drawer-layer.open')`); } };
    const press = async (expr) => {
      const at = await p.eval(`(() => { const e = ${expr}; if (!e) return null; e.scrollIntoView({ block: 'nearest', inline: 'nearest' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
      if (!at) throw new Error(`nothing to press: ${expr}`);
      await (touch ? p.tap(...at) : p.mouse(...at));
    };
    const find = (words) => p.eval(`(() => { const i = document.querySelector('${side} .sb-search input'); i.value = ${q(words)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    /** All of the list at once, however long it is. */
    const list = async () => {
      await p.viewport(w, 3600, touch, touch ? 2 : 1);
      await p.eval(`document.querySelector('${side} .sb-scroll').scrollTop = 0`);
      await sleep(400);
      const rows = await p.eval(LIST(side)), groups = {};
      let at;
      for (const r of rows) if (r.sub !== undefined) groups[(at = r.sub)] = []; else groups[at]?.push(r);
      await p.viewport(w, h, touch, touch ? 2 : 1);
      await sleep(200);
      return { rows, groups, names: (label) => (groups[label] ?? []).map((r) => r.name) };
    };
    /** The chat in the tile that has the focus. */
    const inFront = () => p.eval(`__mod('lib/workspace.ts').then((m) => m.workspace.panes[m.workspace.focused()]?.content.sessionId ?? '')`);
    const goesTo = async (title) => { for (const end = Date.now() + 5000; Date.now() < end; await sleep(100)) if ((await inFront()) === ids[title]) return true; return false; };

    if (touch) check(await until(`__mod('lib/store.ts').then((m) => !m.state.archived && m.allNeeds().map((i) => i.title).join() === ${q(WAITS.join())})`), `${shape}: what waits is known from the start, one in the archive too, before anybody opened the list`, await p.eval(`__mod('lib/store.ts').then((m) => [!!m.state.archived, m.allNeeds().map((i) => i.title)])`));
    for (const [i, name, chats] of [[0, "Kitchen", ["Book list", "Birthday cake"]], [1, "Garden", ["Plants for the shade", "Clean up the backup disk"]], [2, "Office plan", ["Garage door sensor", "Quarterly report"]], [3, "Summer house", ["Weekly plan"]], [4, "Taxes 2026", ["Compare insurance offers", "Refactor the session store", LONG, "Trip to Lisbon"]]])
      await ws(`m.switchWorkspace(${i}); ${chats.map((t, k) => `m.openSession(${q(ids[t])}, ${k ? "{ beside: true }" : "{ pane: m.workspace.focused() }"});`).join(" ")} m.setMosaicName(${i}, ${q(name)});`);
    await ws(`m.switchWorkspace(0); m.focusPane(m.workspace.order()[0])`);
    await sleep(900);

    // ── the list ──
    await part("the list", async () => {
      await drawer();
      const { rows, groups, names } = await list();
      check(rows[0]?.sub === "Needs you" && q(names("Needs you")) === q(WAITS), `${shape}: what waits for the person stands on top, the longest first: a bot's chat, a scheduled run and one from the archive too`, rows.slice(0, 8));
      const heads = rows.filter((r) => r.sub !== undefined);
      check(new Set(heads.map((r) => r.looks)).size === 1 && heads.length > 3, `${shape}: …under a heading like the others`, heads);
      check(names("Pinned").includes("Weekly plan") && !rows.some((r, i) => r.name && rows.findIndex((x) => x.name === r.name) !== i && WAITS.includes(r.name)), `${shape}: …then the pinned ones, and nobody stands there twice`, names("Pinned"));
      const time = (r) => r.kind === "done" ? r.since : r.meta.split(" · ").pop(), rest = (label) => (groups[label] ?? []).filter((r) => ["", "done", "goal"].includes(r.kind)).map((r) => [r.name, time(r)]);
      const near = [...rest("Today"), ...rest("Yesterday")], far = Object.keys(groups).filter((g) => !["Needs you", "Pinned", "Today", "Yesterday"].includes(g)).flatMap(rest);
      check(near.length > 4 && near.every(([, t]) => CLOCK.test(t)) && q(near.find(([n]) => n === "Book list")) === q(["Book list", "9:24 PM"]), `${shape}: a row's time completes its heading: the clock under Today and Yesterday`, near);
      check(far.length > 1 && far.every(([, t]) => DAY.test(t)), `${shape}: …the day under the others`, far);
      check(rows.filter((r) => r.kind === "stopped").every((r) => /^(just now|\d+[mhd] ago)$/.test(r.since)) && rows.some((r) => r.kind === "stopped"), `${shape}: …and what failed says how long ago`, rows.filter((r) => r.kind === "stopped"));
      await shot("list");
      const signs = () => p.eval(`Object.fromEntries([['chats', '.sb-tab[id$="-chats"]'], ['bots', '.sb-tab[id$="-bots"]'], ['more', '.sb-more']].map(([k, s]) => [k, [...document.querySelectorAll('${side} ' + s + ' .sb-tab-sign > *')].map((e) => e.className).join()]))`);
      const open = await signs();
      check(!open.chats && !open.bots && !open.more, `${shape}: one question, one sign: the open list has it in its row, no tab repeats it`, open);
      await sidebarPick(p, "bots", touch);
      const beside = await signs();
      check(beside.chats === "sq sq-approval" && !beside.bots && !beside.more, `${shape}: …and seen from another list only Chats is orange for it`, beside);
      await sidebarPick(p, "chats", touch);
    });
    await part("a pinned one that waits", async () => {
      await rpc("mock_state", { session_id: ids["Weekly plan"], ...asks(need("question", "Is Tuesday free?", 0)) });
      let l = await list();
      check(q(l.names("Needs you")) === q([...WAITS, "Weekly plan"]) && !l.names("Pinned").includes("Weekly plan"), `${shape}: a pinned chat that begins to wait goes up to them`, l.names("Needs you"));
      await rpc("mock_state", { session_id: ids["Weekly plan"], status: "idle", says: {} });
      l = await list();
      check(l.names("Pinned").includes("Weekly plan") && !l.names("Needs you").includes("Weekly plan"), `${shape}: …and answered it is back where it was pinned`, l.names("Pinned"));
    });
    await part("nothing moves", async () => {
      const seen = () => p.eval(LIST(side)).then((rows) => rows.map((r) => r.sub ?? r.name));
      const at = await p.eval(`(() => { const r = document.querySelector('${side} .sb-scroll').getBoundingClientRect(); return [r.left + 80, r.top + r.height * 0.6]; })()`);
      if (touch) {
        await p.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: at[0], y: at[1] }] });
        await p.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: at[0], y: at[1] - 24 }] });
      } else await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at[0], y: at[1] });
      await sleep(200);
      const before = await seen();
      await rpc("mock_state", { session_id: ids["Kitchen lights"], ...asks(need("question", "Which bulbs?", 0)) });
      await sleep(700);
      const during = await seen(), says = await p.eval(`[...document.querySelectorAll('${side} .srow-chat')].find((r) => r.textContent.includes('Kitchen lights'))?.textContent ?? ''`);
      if (touch) await p.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      else await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 890 });
      check(q(before) === q(during) && /Which bulbs\?/.test(says), `${shape}: under a ${touch ? "finger" : "pointer"} no row moves, but it says in its place that it waits`, { before, during, says });
      let after;
      for (const end = Date.now() + 5000; Date.now() < end; await sleep(200)) if ((after = (await list()).names("Needs you")).includes("Kitchen lights")) break;
      check(q(after) === q([...WAITS, "Kitchen lights"]), `${shape}: …and goes up when it is gone`, after);
      await rpc("mock_state", { session_id: ids["Kitchen lights"], status: "idle", says: { done: { at: Date.now(), took: 134_000 } } });
    });
    await part("a row's menu", async () => {
      const labels = async (title) => {
        await p.eval(`document.querySelector('${side} .sb-scroll').scrollTop = 0`);
        await until(`[...document.querySelectorAll('${side} .srow-chat')].some((r) => r.textContent.includes(${q(title)}))`);
        await p.eval(`[...document.querySelectorAll('${side} .srow-chat')].find((r) => r.textContent.includes(${q(title)})).querySelector('.srow-more').click()`);
        await until(`document.querySelector('.menu-pop .menu-item')`);
        return p.eval(`[...document.querySelectorAll('.menu-pop .menu-item .menu-label')].map((e) => e.textContent)`);
      };
      const rest = await labels("Kitchen lights");
      await p.key("Escape", "Escape", 0, 27);
      await until(`!document.querySelector('.menu-pop')`);
      await drawer();
      const busy = await labels("Quarterly report");
      await shot("row-menu");
      check(busy.includes("Stop agent") && !rest.some((l) => l.startsWith("Stop")), `${shape}: a chat that works can be stopped from its row, one at rest has nothing to stop`, { busy, rest });
      await press(`[...document.querySelectorAll('.menu-pop .menu-item')].find((e) => e.querySelector('.menu-label')?.textContent === 'Stop agent')`);
      let status;
      for (const end = Date.now() + 5000; Date.now() < end; await sleep(150)) if (!/running/.test((status = (await rpc("get_session", { session_id: ids["Quarterly report"] })).info.status))) break;
      check(status === "idle", `${shape}: …and is`, status);
      await rpc("mock_state", { session_id: ids["Quarterly report"], status: "running", says: { doing: "Comparing the numbers", since: Date.now() - HOUR } });
      await drawer();
    });

    // ── the other sections ──
    const row = (title) => `[...document.querySelectorAll('${side} .sb-scroll .srow')].find((r) => r.querySelector('.srow-title')?.textContent === ${q(title)})`;
    const says = (title) => p.eval(`(() => { const r = ${row(title)}; return r ? [r.querySelector('.state-line .sq')?.className ?? '', r.querySelector('.state-words')?.textContent ?? ''].join('|') : 'no row'; })()`);
    await part("a bot that waits", async () => {
      await sidebarPick(p, "bots", touch);
      await until(`${row("Forge")}`);
      const others = await p.eval(`[...document.querySelectorAll('${side} .sb-scroll .srow')].filter((r) => r.querySelector('.sq-approval')).length`);
      check((await says("Forge")) === "sq sq-approval|Run the tests?" && others === 1, `${shape}: a bot whose chat waits says it in its row, as that chat does`, { forge: await says("Forge"), others });
      await shot("bots");
      await press(`${row("Forge")}.querySelector('.srow-main')`);
      check(await goesTo("Release notes"), `${shape}: …and pressing it leads to the chat that waits`, await inFront());
    });
    await part("a task that waits", async () => {
      await drawer();
      await sidebarPick(p, "jobs", touch);
      await until(`${row("Water the plants inside")}`);
      check((await says("Water the plants inside")) === "sq sq-approval|Turn on the pump?", `${shape}: a scheduled task whose run waits says for what`, await says("Water the plants inside"));
      await press(`${row("Water the plants inside")}.querySelector('.srow-main')`);
      check(await goesTo("Water the plants inside"), `${shape}: …and pressing it leads there`, await inFront());
    });
    await part("notes", async () => {
      await drawer();
      await sidebarPick(p, "notes", touch);
      await until(`document.querySelector('${side} .sb-scroll .srow, ${side} .sb-scroll .sb-none')`);
      const fields = await p.eval(`[...document.querySelectorAll('${side} input')].filter((e) => e.getClientRects().length && /search|text/.test(e.type)).map((e) => e.getAttribute('aria-label') || e.placeholder)`);
      check(fields.length === 1, `${shape}: over the notes there is one field to search in, the list's own`, fields);
      await sidebarPick(p, "chats", touch);
    });

    // ── the search ──
    await part("the search", async () => {
      const groups = () => p.eval(`[...document.querySelectorAll('${side} .sb-scroll .sb-group')].map((g) => [g.getAttribute('aria-label'), [...g.querySelectorAll('.hit, .srow')].map((r) => ({ title: (r.querySelector('.hit-title') ?? r.querySelector('.srow-title'))?.textContent ?? '', when: (r.querySelector('.hit-when') ?? r.querySelector('.srow-meta'))?.textContent ?? '', text: r.textContent, still: !!r.querySelector('img') }))])`);
      const search = async (words, done) => { await find(words); await until(done, 9000); await sleep(300); return groups(); };
      const files = `document.querySelector('${side} .sb-scroll [data-group="files"] .hit')`;
      const photos = await search("photos", files);
      check(photos[0]?.[0] === "Pictures and files" && q(photos[0][1].map((r) => r.title)) === q(["And the kitchen photo for the painter", "Are these ready to pick?"]) && photos[0][1].every((r) => r.still), `${shape}: "photos" finds the pictures themselves, the newest first, each with a small still and what was written with it`, photos);
      await shot("search-photos");
      const pick = await search("ready to pick", files);
      check(pick.some(([g, rows]) => g === "Pictures and files" && rows.some((r) => r.title === "Are these ready to pick?" && r.still)), `${shape}: a picture is found by the words it was sent with`, pick);
      check(!/\[Attached|\/home\/|\*\*/.test(q([photos, pick])), `${shape}: …and nothing of the app's insides stands in what is found`, q([photos, pick]).slice(0, 600));
      const book = await search("book list", `document.querySelector('${side} .sb-scroll [data-group="chats"] .srow')`);
      check(book.find(([g]) => g === "Chats")?.[1].find((r) => r.title === "Book list")?.when === "Yesterday", `${shape}: without a heading the time names the day`, book);
      const week = await search("week 5", `document.querySelector('${side} .sb-scroll [data-group="messages"] .hit')`), hit = week.find(([g]) => g === "Messages")?.[1].find((r) => /Tomato seedlings/.test(r.text));
      check(hit && /[Ii]n week 5(\D|$)/.test(hit.text) && !/week 15/.test(hit.text) && !/\*\*/.test(hit.text), `${shape}: "week 5" finds week 5, not week 15, in plain words`, week);
      await shot("search-words");
      await press(`[...document.querySelectorAll('${side} .sb-scroll [data-group="messages"] .hit')].find((r) => /Tomato seedlings/.test(r.textContent))`);
      const marked = await until(`document.querySelector('.pane.focused .transcript .flash')`, 8000);
      await sleep(900);
      const there = await p.eval(`(() => { const e = document.querySelector('.pane.focused .transcript .flash'), t = document.querySelector('.pane.focused .transcript').getBoundingClientRect(), box = document.querySelector('.pane.focused .composer')?.getBoundingClientRect(); if (!e) return null; const r = e.getBoundingClientRect(); return { text: e.textContent.slice(0, 60), top: r.top - t.top, bottom: Math.min(t.bottom, box?.top ?? Infinity) - r.bottom }; })()`);
      check(marked && there && /week 5(\D|$)/.test(there.text) && there.top >= 0 && there.bottom >= 0, `${shape}: pressed, the message is marked for a moment and stands in view, all of it`, there);
      await shot("search-found");
      await drawer();
      await find("");
      await until(`document.querySelector('${side} .sb-scroll .vsub')`);
    });

    // ── the bell ──
    await part("the bell", async () => {
      if (shape !== "cover") await drawer(false);
      const bell = shape === "cover" ? `${side} .notification-bell` : ".topbar .notification-bell";
      const number = await p.eval(`(() => { const b = document.querySelector('${bell} .notification-badge'); return b && [b.textContent, b.classList.contains('asks'), document.querySelector('${bell}').getAttribute('aria-label')].join('|'); })()`);
      check(number === "5|true|Notifications, 5 need you", `${shape}: the bell's number is how many chats need the person`, number);
      await press(`document.querySelector('${bell}')`);
      await until(`document.querySelector('.notification-inbox .inbox-list li')`);
      const waits = () => p.eval(`[...document.querySelectorAll('.notification-inbox .inbox-list .waits strong')].map((e) => e.textContent)`);
      const want = WAITS.map((t) => t === "Release notes" ? "Forge · Release notes" : t);
      check(q(await waits()) === q(want), `${shape}: the bell has the same ones in the same order, a bot's by its name too`, await waits());
      await shot("bell");
      await press(`document.querySelector('.notification-inbox .inbox-read-all')`);
      await until(`document.querySelector('.notification-inbox .inbox-read-all').disabled`);
      check(q(await waits()) === q(want), `${shape}: "Mark all read" leaves what still waits`, await waits());
      await mod("notificationInbox", "m.setInboxOpen(false)");
      await until(`!document.querySelector('.notification-inbox')`);
      await drawer();
      const l = await list(), done = l.rows.find((r) => r.name === "Photo album of the trip");
      check(done?.kind === "done" && done.words === "2 of 5 done, stopped", `${shape}: …and the list keeps saying how a chat ended that nobody has looked at`, done);
    });

    // ── the mosaics by their names ──
    if (shape !== "cover") await part("the tabs", async () => {
      await drawer(false);
      await ws(`m.switchWorkspace(0); m.focusPane(m.workspace.order()[0])`);
      await sleep(500);
      const tabs = await p.eval(`[...document.querySelectorAll('.topbar .ws-pill')].filter((e) => e.getClientRects().length).map((e) => { const t = e.querySelector('.ws-title'), s = e.closest('.mosaic-tabs, .ws-strip, .topbar').getBoundingClientRect(), r = e.getBoundingClientRect(); return { name: t.textContent, whole: t.scrollWidth <= t.clientWidth && r.left >= s.left - 1 && r.right <= s.right + 1, asks: !!e.querySelector('.sq-approval'), open: e.matches('.on, .active, [aria-current], [aria-selected="true"]') }; })`);
      check(tabs.every((t) => t.whole) && tabs.some((t) => t.name === "Kitchen"), `${shape}: every mosaic in the bar has its whole name`, tabs);
      const calm = tabs.filter((t) => !t.asks && t.name !== "Kitchen").length, waiting = tabs.filter((t) => t.asks).map((t) => t.name);
      check(waiting.length && (!calm || ["Garden", "Taxes 2026"].every((n) => waiting.includes(n))), `${shape}: …those where a chat waits before the others`, tabs);
      await shot("tabs");
      await p.click(`.topbar .ws-pill[data-ws="1"]`);
      check(await goesTo("Clean up the backup disk"), `${shape}: an orange tab leads to the chat that waits`, await inFront());
      await ws(`m.focusPane(m.workspace.order()[0])`);
      await p.click(`.topbar .ws-pill[data-ws="1"]`);
      check(await goesTo("Clean up the backup disk"), `${shape}: …also from another tile of that mosaic`, await inFront());
      await ws(`m.switchWorkspace(0)`);
    });
    if (shape === "desktop") await part("deleting a mosaic", async () => {
      await p.eval(`(() => { const e = document.querySelector('.topbar .ws-pill[data-ws="2"]'), r = e.getBoundingClientRect(); e.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.x + 20, clientY: r.y + 12 })); })()`);
      await until(`document.querySelector('.menu-pop .menu-item')`);
      await press(`[...document.querySelectorAll('.menu-pop .menu-item')].find((e) => /^Delete mosaic/.test(e.querySelector('.menu-label')?.textContent))`);
      await until(`document.querySelector('.modal .btn-danger, .modal .btn')`);
      const asked = await p.eval(`document.querySelector('.modal').innerText`);
      check(/Delete “Office plan”\?/.test(asked) && /Its 2 chats stay in the list\./.test(asked), `${shape}: deleting a mosaic asks by its name, and says what stays`, asked);
      await p.clickText(".modal .btn", "Delete");
      const gone = await until(`![...document.querySelectorAll('.topbar .ws-title')].some((e) => e.textContent === 'Office plan')`);
      await press(`[...document.querySelectorAll('.toasts button')].find((b) => b.textContent.trim() === 'Undo')`);
      const back = await until(`__mod('lib/workspace.ts').then((m) => m.usedWorkspaces().some((i) => m.workspace.titleOf(i) === 'Office plan' && m.workspace.orderOf(i).length === 2))`);
      check(gone && back, `${shape}: …Undo brings it back, with its name and its tiles`, { gone, back });
      await ws(`m.switchWorkspace(0)`);
    });
    if (touch) await part("the mosaics in the open list", async () => {
      await drawer();
      const strip = await p.eval(`[...document.querySelectorAll('${side} .sb-ws .ws-pill')].filter((e) => e.getClientRects().length).map((e) => { const t = e.querySelector('.ws-title') ?? e; return { name: t.textContent, whole: t.scrollWidth <= t.clientWidth && e.getBoundingClientRect().right <= document.querySelector('${side} .sb-ws-all').getBoundingClientRect().left }; })`);
      check(strip.length > 1 && strip.every((t) => t.whole && !/^\d+$/.test(t.name)) && strip.some((t) => t.name === "Kitchen"), `${shape}: over the list they stand by their whole names, none by a number`, strip);
      // A notice lies on the list right above its foot: over neither its search field, its tabs, its close button nor the bell in the foot.
      await mod("ui", `m.toast({ level: 'info', message: 'Saved to your notes', action: { label: 'Undo', run: () => {} } })`);
      await until(`document.querySelector('.toasts .toast')?.getAnimations().every((a) => a.playState !== 'running')`);
      await sleep(400);
      const at = await p.eval(`(() => { const box = (s) => { const r = document.querySelector(s).getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom }; }; const words = document.querySelector('.toasts .toast :is(.toast-line, .toast-msg)'); return { whole: words.scrollWidth <= words.clientWidth, note: box('.toasts .toast'), list: box('${side}'), foot: box('${side} .sb-foot'), must: ['.sb-tabs', '.sb-toggle', '.sb-search', '.sb-foot'].map((s) => box('${side} ' + s)), wide: innerWidth, undo: document.querySelector('.toasts .toast .btn').offsetHeight }; })()`);
      const over = (a, b) => a.l < b.r && a.r > b.l && a.t < b.b && a.b > b.t;
      check(at.whole && at.note.l >= 0 && at.note.r <= at.wide && at.foot.t - at.note.b >= 0 && at.foot.t - at.note.b < 24 && !at.must.some((m) => over(at.note, m)), `${shape}: a notice lies on the open list right above its foot, over neither its search, its tabs, its close button nor the bell, and has its own words whole`, at);
      check(at.undo >= 44, `${shape}: …and its Undo is a finger's size`, at.undo);
      await shot("notice");
      await mod("ui", `m.toasts().forEach((t) => m.dismissToast(t.id))`);
      await drawer(false);
    });
    await part("all mosaics", async () => {
      await mod("mosaicsPage", "m.openMosaics()");
      await until(`document.querySelectorAll('.mosaics-page .mz-tile').length > 8`);
      await sleep(400);
      const tiles = await p.eval(`[...document.querySelectorAll('.mosaics-page .mz-tile')].map((e) => { const t = e.querySelector('.mz-tile-title'), a = e.getBoundingClientRect(), b = t?.getBoundingClientRect(), line = t && parseFloat(getComputedStyle(t).lineHeight); return { name: t?.textContent ?? '', lines: b ? b.height / line : 0, inside: !!b && b.top >= a.top - 1 && b.bottom <= a.bottom + 1 && b.right <= a.right + 1, sign: [...e.querySelectorAll('.sq, .tess')].map((s) => s.className).join(), texts: [...e.querySelectorAll('.mz-tile-text')].map((x) => x.textContent) }; })`);
      check(tiles.every((t) => t.name && t.inside && t.lines >= 0.95 && Math.abs(t.lines - Math.round(t.lines)) < 0.1), `${shape}: every small tile has its chat's name, in whole lines`, tiles.filter((t) => !(t.name && t.inside && t.lines >= 0.95)));
      const disk = tiles.find((t) => t.name === "Clean up the backup disk");
      check(/sq-approval/.test(disk?.sign) && tiles.filter((t) => t.name === "Birthday cake").every((t) => !t.sign), `${shape}: …and its sign, a chat at rest none`, tiles.map((t) => [t.name, t.sign]));
      await shot("mosaics");
      await mod("mosaicsPage", "m.closeMosaics()");
      await until(`!document.querySelector('.mosaics-page')`);
    });

    // ── where one starts on a phone ──
    if (shape === "cover") await part("jump back in", async () => {
      await ws(`m.switchWorkspace(6)`);
      const seen = `[...document.querySelectorAll('.recent .recent-row')].filter((e) => { const r = e.getBoundingClientRect(); return e.checkVisibility() && r.left >= 0 && r.right <= innerWidth && r.width; })`;
      await until(`${seen}.length`);
      await sleep(500);
      const rows = await p.eval(`${seen}.map((e) => { const s = e.querySelector('.state-line .sq, .state-line .tess')?.getBoundingClientRect(), t = e.querySelector('.state-words')?.getBoundingClientRect(), n = e.querySelector('.srow-title')?.getBoundingClientRect(); return { name: e.querySelector('.srow-title')?.textContent ?? e.textContent, words: e.querySelector('.state-words')?.textContent ?? '', near: !s || (t && t.left - s.right < 12 && s.left - n.left < 3) }; })`);
      const known = rows.map((r) => r.name);
      check(rows.length > 2 && new Set(known).size === rows.length, `${shape}: "Jump back in" has every chat once`, known);
      check(known[0] === "Old garage plan" && rows[0].words === "Send it to the builder?" && rows.every((r) => r.near), `${shape}: …first what waits, with the reason under its name and the sign beside it`, rows);
      await shot("start");
    });
    if (shape === "desktop") await part("stopping all", async () => {
      const busy = () => p.eval(`__mod('lib/store.ts').then((m) => Object.values(m.state.sessions).filter((s) => s.info.kind !== 'subagent' && /^(running|awaiting_approval|compacting)$/.test(s.info.status)).length)`);
      const n = await busy();
      const ask = async () => {
        await mod("ui", "m.setPaletteOpen(true)");
        await until(`document.querySelector('.palette input')`);
        await p.eval(`(() => { const i = document.querySelector('.palette input'); i.value = 'stop all'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
        const row = `[...document.querySelectorAll('.palette [role="option"], .palette button')].find((e) => /Stop all agents/.test(e.textContent))`;
        await until(row);
        const text = await p.eval(`${row}?.textContent ?? ''`);
        await p.eval(`${row}.click()`);
        await until(`document.querySelector('.modal .btn')`);
        return [text, await p.eval(`document.querySelector('.modal').innerText`)];
      };
      const [text, asked] = await ask();
      check(text.includes(`${n} chats`) && /Stop all agents\?/.test(asked) && asked.includes(`${n} chats stop`), `${shape}: stopping all of them asks once, and says how many`, { n, text, asked });
      await shot("stop-all");
      await p.clickText(".modal .btn", "Cancel");
      await sleep(300);
      check((await busy()) === n, `${shape}: …Cancel stops none`, await busy());
      await ask();
      await p.clickText(".modal .btn", "Stop all");
      check(await until(`__mod('lib/store.ts').then((m) => !Object.values(m.state.sessions).some((s) => s.info.kind !== 'subagent' && /^(running|compacting)$/.test(s.info.status)))`), `${shape}: …Stop all stops them`, await busy());
    });
    // ── nine tiles on one screen: what doesn't fit goes, nothing is cut to a letter ──
    if (shape === "desktop") await part("nine tiles", async () => {
      const nine = [
        ["A room by the river in Porto", asks(need("question", "The quiet hotel by the river or the one near the station?", 12 * MIN))],
        ["Sort the holiday pictures", asks(need("approval", "Delete 214 doubles?", 4 * MIN), need("question", "Which year first?", MIN))],
        ["Numbers for the tax office", works("Comparing the numbers of all twelve regions", 65 * MIN, { far: [3, 7] })],
        ["Which washing machine is quiet enough for the flat below", works("Reading three tests", 3 * MIN)],
        ["Bike lights", { status: "error", says: { stopped: "Gemma 4 can't be reached", helps: "Try again" } }],
        ["Plan for the attic", works("Drawing the stairs", 9 * MIN)], ["Letter to the gardener", works("Writing a reply", MIN)],
        ["Soup for eight", { status: "idle", says: { done: { at: Date.now(), took: 134_000 } } }], ["Songs for the wedding", { status: "idle", says: { done: { at: Date.now(), took: 340_000, far: [2, 5] } } }],
      ];
      for (const [t] of nine) await make(t);
      await ws(`m.switchWorkspace(7); ${nine.map(([t], k) => `m.openSession(${q(ids[t])}, ${k ? "{ beside: true }" : "{ pane: m.workspace.focused() }"});`).join(" ")}`);
      const panes = `[...document.querySelectorAll('.pane')].filter((e) => e.checkVisibility({ visibilityProperty: true }) && e.getBoundingClientRect().width)`;
      await until(`${panes}.length === 9`);
      for (const [t, state] of nine) await rpc("mock_state", { session_id: ids[t], ...state });
      for (const [width, height] of [[1440, 900], [2560, 1080]]) {
        await p.viewport(width, height, false, 1);
        await sleep(900);
        const heads = await p.eval(`${panes}.map((e) => {
          const l = e.querySelector('.pane-head .state-line'), b = l?.getBoundingClientRect(), w = l?.querySelector('.state-words'), r = w?.getBoundingClientRect(), n = e.querySelector('.title-text');
          const on = (x) => !!x && x.bottom > b.top + 3 && x.top < b.bottom - 3;
          return { name: n.textContent, inIt: e.classList.contains('focused'), named: n.getBoundingClientRect().width / parseFloat(getComputedStyle(n).fontSize), sign: on(l?.querySelector('.sq, .tess')?.getBoundingClientRect()), words: on(r), room: r && (Math.min(r.right, b.right) - r.left) / parseFloat(getComputedStyle(l).fontSize), whole: !!w && w.scrollWidth <= w.clientWidth + 1 && r.right <= b.right + 1, dots: w && getComputedStyle(w).textOverflow, since: on(l?.querySelector('.state-since')?.getBoundingClientRect()) };
        })`);
        const others = heads.filter((l) => !l.inIt), bad = others.filter((l) => !(l.sign && (!l.words || l.whole || (l.room >= 4 && l.dots === "ellipsis")) && (l.words || !l.since)));
        check(others.length === 8 && !bad.length, `${shape} ${width}: in nine tiles every header has its sign, and its words whole, or enough of them, or none`, { tiles: heads.length, bad });
        check(heads.some((l) => l.inIt && l.name === "Songs for the wedding" && !l.sign), `${shape} ${width}: …and what the person is in themselves needs none for having finished`, heads.filter((l) => l.inIt));
        await shot(`nine-${width}`);
      }
    });
    check(!p.errors.length, `${shape}: no errors on the page`, p.errors.slice(0, 3));
    close();
    await p.close();
  }
  finish();
});
