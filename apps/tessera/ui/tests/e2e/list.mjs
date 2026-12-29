// The list of chats under a person's hands: names that don't fit, large letters, one sign for one question, its search,
// the place it was left at, the keyboard, a finger's stroke, and the lists beside it (scheduled, the archive, the bell).
// (Who stands where in it: names.mjs, finding.mjs. What a chat's line says: chat-now.mjs.)
import { SHOTS, check, device, finish, mock, run, sidebarPick, signIn, sleep, wsClient, zoneAt } from "./cdp.mjs";

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR, q = JSON.stringify;
const NOW = 14;
/** Names as people write them: two that begin alike, long ones, short ones, one long word. */
const PAIR = ["Why does the pump hum at night", "Why does the pump hum by day"];
const NAMES = [...PAIR, "Move the website to the new server", "Move the website to the old domain name", "Compost smells", "Backups to the box failed again", "Rezept Kürbissuppe für sechs Personen",
  "Taxes", "Donaudampfschifffahrtsgesellschaft", "Wooden shed: everything, from planks to the first paint", "Bread", "The greenhouse heater's thermostat"];
const SHAPES = [["cover", 344, 882, true], ["phone", 412, 915, true], ["fold", 769, 693, true], ["tablet-up", 822, 1316, true], ["tablet", 1316, 822, true], ["laptop", 1536, 864, false]];
const only = (process.env.ONLY ?? "").split(",").filter(Boolean);

async function world(name) {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const c = await wsClient(name), ids = {}, T = Date.now(), midnight = T - NOW * HOUR - (T % HOUR);
  const rpc = async (method, params) => { const r = await c.rpc(method, params); if (r.error) throw new Error(`${method}: ${q(r.error)}`); return r.result; };
  for (const s of await rpc("list_sessions", {})) await rpc("delete_session", { session_id: s.id }).catch(() => {});
  for (const j of await rpc("list_jobs")) await rpc("delete_job", { id: j.id });
  for (const n of await rpc("list_notification_inbox")) await rpc("cancel_notification", { id: n.id }).catch(() => {});
  const make = async (title, state) => {
    ids[title] = (await rpc("mock_session", { title, entries: [{ kind: "user", text: "How is it going?" }, { kind: "assistant", text: `About ${title}: it is going well. ${"The leaves tell when it is too much. ".repeat(3)}` }] })).id;
    await rpc("update_session", { session_id: ids[title], title });
    if (state) await rpc("mock_state", { session_id: ids[title], ...state });
  };
  for (const [i, title] of NAMES.entries()) await make(title, { status: "idle", updated_at: midnight - (i < 6 ? 3 * HOUR + i * MIN : (i - 4) * DAY) });
  for (let i = 1; i < 25; i++) await make(`Garden diary, page ${i}`, { status: "idle", updated_at: midnight - (12 + i) * DAY });
  await make("Reading list", { status: "running", says: { doing: "Reading the second book", since: T - 3 * MIN } });
  const asks = (kind, what, ago) => ({ status: "awaiting_approval", says: { needs: [{ kind, what, since: T - ago }] } });
  return { rpc, ids, T, make, asks, close: () => c.close() };
}

/** What a row's words take, line by line, as they are drawn. */
const LINES = `(e) => { const r = document.createRange(), out = []; for (const w = document.createTreeWalker(e, NodeFilter.SHOW_TEXT); w.nextNode();) { r.selectNodeContents(w.currentNode); for (const b of r.getClientRects()) if (b.width > 1) { const l = out.find((x) => Math.abs(x.top - b.top) < 5); l ? (l.right = Math.max(l.right, b.right), l.bottom = Math.max(l.bottom, b.bottom)) : out.push({ top: b.top, bottom: b.bottom, right: b.right }); } } return out; }`;
/** The rows in view: what their names show, and where their words stand. */
const rowsOf = (p, sel) => p.eval(`(() => {
  const lines = ${LINES}, pane = document.querySelector('${sel}').closest('.sb-scroll, .pane, .launcher').getBoundingClientRect();
  return [...document.querySelectorAll('${sel}')].filter((e) => { const r = e.getBoundingClientRect(); return r.top >= pane.top - 1 && r.bottom <= pane.bottom + 1; }).map((e) => {
    const name = e.querySelector('.srow-title, .hit-title'), box = name.getBoundingClientRect(), r = e.getBoundingClientRect(), small = e.querySelector('.srow-meta, .state-line, .hit-when, .nrow-preview');
    const inside = (b) => b.top >= box.top - 2 && b.bottom <= box.bottom + 2;
    // Each part of the name that can be read and is cut at its end.
    const parts = [name, ...name.querySelectorAll('span')].filter((x) => getComputedStyle(x).overflowX !== 'visible' && inside(x.getBoundingClientRect()));
    const cuts = parts.filter((x) => x.scrollWidth > x.clientWidth + 1 || x.scrollHeight > x.clientHeight + 4).length;
    const words = lines(name).filter(inside), line = small && lines(small)[0];
    return { name: name.textContent, cuts, lines: words.length, whole: !cuts, top: r.top, bottom: r.bottom, first: words[0]?.top, last: words.at(-1)?.bottom, small: small?.textContent ?? '', line, under: !!line && line.top >= (words.at(-1)?.bottom ?? 0) - 6 };
  });
})()`);
/** Between two rows there is clearly more room than inside one. */
const airy = (rows) => rows.slice(1).map((r, i) => [r.name, (rows[i].line?.bottom ?? rows[i].last) - 0, r.first]).every(([, end, begin], i) => begin - end >= Math.max(8, rows[i].line ? rows[i].line.top - rows[i].last + 8 : 0));

run(async () => {
  for (const [shape, w, h, touch] of SHAPES) {
    if (only.length && !only.includes(shape)) continue;
    console.log(`— ${shape}`);
    const { rpc, ids, T, asks, close } = await world(`List ${shape}`), p = await device();
    await p.viewport(w, h, touch, 1);
    await p.send("Emulation.setTimezoneOverride", { timezoneId: zoneAt(NOW) });
    await signIn(p, `List ${shape}`);
    await p.theme("dark");
    const mod = (f, js) => p.eval(`__mod('${f}').then((m) => { ${js} })`), ws = (js) => mod("lib/workspace.ts", js);
    const narrow = await p.eval(`!document.querySelector('.sidebar:not(.drawer)')`), side = narrow ? ".drawer-layer.open .sidebar" : ".sidebar:not(.drawer)", list = `${side} .sb-scroll`;
    const drawer = async (on = true) => { if (narrow) { await mod("lib/ui.ts", `m.setDrawerOpen(${on})`); await sleep(450); } };
    const size = async (px) => { await mod("lib/prefs.ts", `m.setPrefs('fontSize', ${px})`); await sleep(300); };
    const shot = async (name) => { for (const theme of ["dark", "light"]) { await p.theme(theme); await sleep(120); await p.shot(`${SHOTS}/list-${shape}-${name}-${theme}.png`); } await p.theme("dark"); };
    const press = async (sel) => { const b = await p.box(sel); await (touch ? p.tap(b.cx, b.cy) : p.mouse(b.cx, b.cy)); };
    const at = () => p.eval(`document.querySelector('${list}').scrollTop`);
    const find = (words) => p.eval(`(() => { const i = document.querySelector('${side} .sb-search input'); i.focus(); i.value = ${q(words)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await ws(`m.openSession(${q(ids.Taxes)}, { pane: m.workspace.focused() })`);
    await p.waitFor(`document.querySelector('.pane.focused .item-user')`);

    // ── names that don't fit, at each size of text ──
    await drawer();
    await p.waitFor(`document.querySelectorAll('${list} .srow').length > 6`);
    for (const [name, px] of [["normal", 14], ["large", 16], ["largest", 22]]) {
      await size(px);
      const rows = await rowsOf(p, `${list} .srow-chat`);
      check(rows.length > (px > 14 ? 3 : 4) && rows.every((r) => r.cuts <= 1), `${shape}, ${name}: no name is cut twice`, rows.map((r) => [r.name, r.cuts]));
      const pair = rows.filter((r) => PAIR.includes(r.name));
      if (px > 14) {
        check(rows.every((r) => r.whole || r.lines === 2) && rows.every((r) => r.lines <= 2), `${shape}, ${name}: a name that doesn't fit on one line has two`, rows.map((r) => [r.name, r.lines, r.whole]));
        check(rows.every((r) => !r.small || (r.under && r.line.top - r.last < 8)), `${shape}, ${name}: the time, or what it does, stands small right under it`, rows.map((r) => [r.name, r.small, r.last, r.line?.top]));
        check(airy(rows), `${shape}, ${name}: there is clearly more room between two chats than inside one`, rows.map((r) => [r.name, r.first, r.last, r.line?.top, r.line?.bottom]));
        const [end, all] = await p.eval(`(async () => { const s = document.querySelector('${list}'), u = s.querySelector('.vrows'); s.scrollTop = 1e6; await new Promise((r) => setTimeout(r, 250)); const last = u.lastElementChild.getBoundingClientRect().bottom, own = u.getBoundingClientRect().bottom; s.scrollTop = 0; await new Promise((r) => setTimeout(r, 250)); return [Math.abs(last - own), [...u.children].every((li) => li.scrollHeight <= li.clientHeight + 1)]; })()`);
        check(end < 2 && all, `${shape}, ${name}: the list is as long as its rows, and no row's words reach into the next`, { end, all });
      } else check(pair.length === 2 && pair.every((r) => r.lines === 1), `${shape}, ${name}: one line each`, pair);
      await shot(`names-${name}`);
    }
    // ── scheduled, notes, bots, a search and the start page with the largest letters ──
    const far = new Date(T + 40 * DAY), day = far.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: zoneAt(NOW) });
    const pays = await rpc("save_job", { job: { id: "", name: "Pay the greenhouse insurance", schedule: "0 9 1 * *", prompt: "Remind me.", cwd: "/home/user/projects", enabled: true, permission: "ask" } });
    await rpc("save_job", { job: { id: "", name: "Water the plants inside", schedule: "0 9 * * *", prompt: "Say when.", cwd: "/home/user/projects", enabled: false, permission: "ask" } });
    await sidebarPick(p, "jobs", narrow);
    await p.waitFor(`document.querySelectorAll('${list} .ux-job-row').length === 2`);
    await mod("lib/store.ts", `m.setState('jobs', (j) => j.id === ${q(pays.id)}, 'next_run', ${+far})`);
    await sleep(300);
    let jobs = await rowsOf(p, `${list} .srow`);
    const pay = jobs.find((r) => r.name.startsWith("Pay"));
    check(pay && pay.cuts <= 1 && pay.small.replace("Next run ", "").startsWith(day) && !/20\d\d|:/.test(pay.small), `${shape}: a task weeks away says its day, without year or clock`, [day, pay]);
    check(jobs.every((r) => r.whole && r.under), `${shape}: its name comes first and whole, the day under it`, jobs);
    const went = (status) => mod("lib/store.ts", `m.setState('jobs', (j) => j.id === ${q(pays.id)}, { last_status: ${status}, last_run: ${T - 3 * DAY}, last_end: ${T - 3 * DAY} })`);
    await went("'interrupted'");
    await sleep(200);
    const said = await p.eval(`[...document.querySelectorAll('${list} .ux-job-row')].map((r) => {
      const words = r.querySelector('.state-words'), line = r.querySelector('.state-line');
      return { words: words?.textContent, cut: !!words && (words.scrollWidth > words.clientWidth + 1 || line.scrollHeight > line.clientHeight + 1), sizes: [...new Set([...r.querySelectorAll('.srow-meta, .state-line')].map((e) => getComputedStyle(e).fontSize))] };
    })`);
    check(said.some((r) => r.words) && said.every((r) => !r.cut && r.sizes.length === 1), `${shape}: how a task went is said to its end, in letters as large as its day`, said);
    await shot("scheduled-largest");
    await went("undefined");
    for (const [title, content] of [["What the greenhouse needs before the first frost", "Bubble wrap, two thermometers and a new seal for the door.\n"], ["Groceries", "Milk, eggs, flour, and the good olive oil if they have it.\n"], ["Phone numbers", "Plumber: ask Anna. Chimney: in the blue folder.\n"]]) await rpc("save_note", { title, content });
    await sidebarPick(p, "notes", narrow);
    await p.waitFor(`document.querySelectorAll('${list} .nrow:not(.nrow-loading)').length > 2`);
    await sleep(300);
    const notes = await rowsOf(p, `${list} .nrow`);
    check(notes.length > 1 && notes.every((r) => r.cuts <= 1) && airy(notes), `${shape}: a note's name and its first words stand closer than two notes`, notes);
    await shot("notes-largest");
    await sidebarPick(p, "bots", narrow);
    await sleep(300);
    await shot("bots-largest");
    // (Only a phone's start page has the last chats, over the message box of a new chat.)
    await drawer(false);
    if (w < 500) {
      await ws("m.switchWorkspace(1); m.newChat();");
      await p.waitFor(`document.querySelector('.recent .recent-row')?.checkVisibility()`);
      await p.eval(`document.querySelector('.recent').scrollIntoView({ block: 'end' })`);
      await sleep(400);
      const last = await rowsOf(p, ".recent-row");
      check(last.length > 1 && last.every((r) => r.cuts <= 1 && r.under && r.line.top - r.last < 8) && airy(last), `${shape}: in "Jump back in" a chat's time stands closer to its name than to the next one`, last);
      await shot("start-largest");
    }
    await ws("m.switchWorkspace(0)");
    await drawer();
    await sidebarPick(p, "chats", narrow);
    await find("kürbis");
    await p.waitFor(`document.querySelector('${list} .sb-group .srow')`);
    await sleep(900);
    await shot("search-largest");
    await size(14);
    const found = await rowsOf(p, `${list} .srow`);
    check(found.every((r) => r.cuts <= 1), `${shape}: what a search finds is cut once at most`, found);
    await shot("search");

    // ── its × ──
    await find("the");
    await sleep(1200);
    await p.eval(`(() => { const s = document.querySelector('${list}'); s.scrollTop = 400; })()`);
    await sleep(100);
    await press(`${side} .sb-search .icon-btn`);
    await sleep(350);
    const after = { typing: await p.eval(`document.activeElement === document.querySelector('${side} .sb-search input')`), top: await at(), words: await p.eval(`document.querySelector('${side} .sb-search input').value`) };
    check(after.typing && after.top === 0 && after.words === "", `${shape}: × leaves the cursor in the search, and the list at its top`, after);
    await p.eval(`document.activeElement.blur()`);

    // ── one question, one sign for it beside the ones that lead there ──
    await mock("/__mock/live-wall", { phase: "seed", id: "ses_asks", title: "Clean up old files", notes: 1, steps: 2, elapsed: 60_000 });
    await mock("/__mock/live-wall", { phase: "approve" });
    await drawer(false);
    await ws(`m.openSession('ses_asks', { pane: m.workspace.focused() })`);
    await p.waitFor(`document.querySelector('.pane.focused .need-card .need-title')`);
    await sleep(700);
    const signs = await p.eval(`(() => { const seen = (e) => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden'; return {
      tab: [...document.querySelectorAll('.topbar .ws-pill.active .sq')].filter(seen).length, menu: [...document.querySelectorAll('.others-wait')].filter(seen).length,
      line: [...document.querySelectorAll('.pane.focused .work-head')].filter(seen).map((e) => e.textContent.trim()).join('|'), card: document.querySelectorAll('.pane.focused .need-card').length }; })()`);
    check(signs.card === 1 && !signs.tab && !/Needs you/.test(signs.line), `${shape}: the card is on the screen: neither the tab of its mosaic nor the line above it says so again`, signs);
    await shot("asks");
    await drawer();
    const chats = await p.eval(`({ tab: document.querySelectorAll('${side} .sb-tab[id$="-chats"] .sq').length, row: document.querySelectorAll('${list} .srow [data-state="needs"] .sq-approval').length })`);
    check(!chats.tab && chats.row === 1, `${shape}: the open list says it in its row, its own tab has no sign`, chats);
    if (narrow) await shot("asks-list");
    await sidebarPick(p, "bots", narrow);
    check(await p.eval(`document.querySelectorAll('${side} .sb-tab[id$="-chats"] .sq-approval').length`) === 1, `${shape}: …which it has while another list is open`);
    await sidebarPick(p, "chats", narrow);
    const request = await p.eval(`__mod('lib/store.ts').then((m) => m.state.sessions.ses_asks.approvals.find((a) => !a.answered)?.id ?? m.state.sessions.ses_asks.approvals[0]?.id)`);
    await rpc("respond_approval", { session_id: "ses_asks", request_id: request, decision: "deny" }).catch(() => {});
    await mock("/__mock/live-wall", { phase: "finish" });
    await sleep(400);

    // ── where it was left ──
    if (narrow) {
      await p.eval(`document.querySelector('${list}').scrollTop = 520`);
      await sleep(250);
      const was = await at(), row = await p.eval(`(() => { const s = document.querySelector('${list}').getBoundingClientRect(), r = [...document.querySelectorAll('${list} .srow')].find((r) => r.getBoundingClientRect().top > s.top + 60).getBoundingClientRect(); return [r.left + 60, r.top + r.height / 2]; })()`);
      await p.tap(...row);
      await sleep(700);
      check(await p.eval(`!document.querySelector('.drawer-layer.open')`), `${shape}: a tap opens the chat`);
      await drawer();
      const again = { was, now: await at(), rows: (await rowsOf(p, `${list} .srow`)).length };
      check(was > 300 && Math.abs(again.now - was) < 3 && again.rows > 4, `${shape}: opened again the list is where it was left`, again);
      await drawer(false);
      await rpc("mock_state", { session_id: ids.Bread, ...asks("question", "Rye or wheat?", 5_000) });
      await sleep(300);
      await drawer();
      check(await at() === 0 && await p.eval(`document.querySelector('${list}').innerText.includes('Rye or wheat?')`), `${shape}: …but at its top when something new waits`, await at());
      await rpc("mock_state", { session_id: ids.Bread, status: "idle", says: {} });

      // ── a stroke to the left ──
      const finger = (type, x, y) => p.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
      const stroke = async (from, to, y, steps, pause) => {
        await finger("touchStart", from, y);
        let far = 0;
        for (let k = 1; k <= steps; k++) { await finger("touchMove", from + ((to - from) * k) / steps, y + k * 0.4); await sleep(pause); far = Math.min(far, await p.eval(`document.querySelector('.drawer-panel').getBoundingClientRect().left`)); }
        await finger("touchEnd");
        await sleep(500);
        return { far: Math.round(far), open: await p.eval(`!!document.querySelector('.drawer-layer.open')`) };
      };
      await sleep(1200);
      const short = await stroke(250, 215, 420, 5, 16);
      check(short.open && short.far < -10, `${shape}: a short stroke to the left moves the list with the finger, and it comes back`, short);
      for (const [name, steps, pause] of [["slow", 14, 40], ["quick", 4, 8]]) {
        const gone = await stroke(260, 60, 420, steps, pause);
        check(!gone.open && gone.far < -60, `${shape}: a ${name} stroke to the left closes the list, with the finger`, gone);
        await drawer();
      }
    }

    // ── the archive ──
    for (const t of ["Wooden shed: everything, from planks to the first paint", "Donaudampfschifffahrtsgesellschaft", PAIR[0]]) await rpc("update_session", { session_id: ids[t], archived: true });
    await p.eval(`__mod('lib/store.ts').then((m) => m.refreshArchived())`);
    await sleep(300);
    check(await p.eval(`![...document.querySelectorAll('${list} .sb-sub')].some((e) => /Archived/.test(e.textContent))`), `${shape}: no heading of the list says “Archived”`);
    await press(`${side} .sb-more`);
    await p.waitFor(`document.querySelector('${side} .sb-more-menu .sb-archived')`);
    const way = await p.box(`${side} .sb-archived`);
    check(way.h >= (touch ? 44 : 32), `${shape}: the archive is in More, a row like the others`, way);
    await shot("more");
    await press(`${side} .sb-archived`);
    await p.waitFor(`document.querySelectorAll('.archived-view .archived-row').length > 2`);
    await sleep(300);
    const put = await p.eval(`[...document.querySelectorAll('.archived-row')].map((r) => { const t = r.querySelector('.archived-title').getBoundingClientRect(), b = r.querySelector('.archived-back'), at = b.getBoundingClientRect(), cs = getComputedStyle(b); return { row: r.getBoundingClientRect().width, name: t.width, back: [at.width, at.height], framed: cs.boxShadow !== 'none' || cs.borderTopWidth !== '0px' || !/rgba\\(0, 0, 0, 0\\)|transparent/.test(cs.backgroundColor) }; })`);
    check(put.every((r) => !r.framed && r.back[0] < 76 && r.back[1] >= 44 && r.name > r.row * 0.5), `${shape}: Restore is a word a finger can hit, the name has most of the row`, put);
    await shot("archive");
    await p.key("Escape", "Escape", 0, 27);
    await sleep(300);

    // ── the bell ──
    for (let i = 0; i < 14; i++) await rpc("mock_inbox", { add: { title: `Page ${i + 1}`, body: "Done.", says: "Done.", who: `Garden diary, page ${i + 1}`, kind: "finished", source: "chat", session_id: ids[`Garden diary, page ${i + 1}`] } });
    const old = (await rpc("mock_inbox", { add: { title: "Needs your input", body: "Which year first?", says: "Which year first?", who: "Bread", kind: "question", source: "chat", session_id: ids.Bread } })).id;
    const fell = (await rpc("mock_inbox", { add: { title: "Stopped by an error", body: "The model is busy", says: "Stopped: The model is busy", who: "Compost smells", kind: "error", source: "chat", session_id: ids["Compost smells"], due_at: T - 5 * DAY } })).id;
    await drawer(false);
    await mod("lib/notificationInbox.ts", "m.setInboxOpen(true)");
    await p.waitFor(`document.querySelector('[data-notification="${old}"]')`);
    await sleep(500);
    const bell = await p.eval(`(() => { const box = document.querySelector('.notification-inbox').getBoundingClientRect(), row = document.querySelector('[data-notification="${old}"]'), probe = document.createElement('i'); probe.style.color = 'var(--warn)'; document.body.append(probe); const warn = getComputedStyle(probe).color; probe.remove();
      const all = document.querySelector('.inbox-content');
      return { bottom: box.bottom / innerHeight, more: all.scrollHeight - all.clientHeight > 1, sign: !!row.querySelector('.sq-approval'), orange: getComputedStyle(row.querySelector('.inbox-says')).color === warn, times: [...document.querySelectorAll('.inbox-list time')].map((e) => e.textContent) }; })()`);
    check(!bell.sign && !bell.orange, `${shape}: a question that waits no longer isn't orange in the bell`, bell);
    check(bell.times.length > 10 && !bell.times.some((t) => /ago/.test(t)), `${shape}: every entry has its moment written the same way`, bell.times);
    check(bell.bottom > 0.9 || !bell.more, `${shape}: the bell uses the height there is before it scrolls`, bell);
    await shot("bell");
    void fell;
    await p.key("Escape", "Escape", 0, 27);
    await sleep(300);

    // ── offline ──
    await drawer();
    await p.eval(`Promise.all([__mod('lib/store.ts'), __mod('lib/backend.ts'), __mod('lib/ui.ts')]).then(async ([m, { backend }, ui]) => { await backend.disconnect(); m.setState('conn', { state: 'offline', error: 'no route' }); ui.setOfflineLate(true); })`);
    await sleep(300);
    const word = await p.eval(`(() => { const e = document.querySelector('${side} .sb-foot .conn-badge'), t = e.querySelector('.conn-summary'), r = t?.getBoundingClientRect(), b = document.querySelector('${side} .sb-foot .notification-bell')?.getBoundingClientRect(); return { says: t?.textContent, clear: !b || (!!r && (r.left >= b.right - 6 || r.right <= b.left + 6)) }; })()`);
    check(word.says === "Offline" && word.clear, `${shape}: where “Connected” stood it says “Offline”`, word);
    await shot("offline");
    check(!p.errors.length, `${shape}: nothing in the console`, p.errors.slice(0, 3));
    close();
    await p.close();
  }

  // ── the keyboard ──
  if (!only.length || only.includes("keys")) {
    console.log("— keyboard");
    const { rpc, ids, asks, close } = await world("List keys"), p = await device();
    await p.viewport(1536, 864);
    await p.send("Emulation.setTimezoneOverride", { timezoneId: zoneAt(NOW) });
    await signIn(p, "List keys");
    await p.theme("dark");
    const list = ".sidebar:not(.drawer) .sb-scroll", KEYS = { ArrowDown: 40, ArrowUp: 38, ArrowRight: 39, Home: 36, End: 35, Tab: 9, Escape: 27 };
    const key = async (k, mods = 0) => { await p.key(k, k, mods, KEYS[k]); await sleep(120); };
    const on = () => p.eval(`(() => { const e = document.activeElement, r = e.getBoundingClientRect(), s = document.querySelector('${list}').getBoundingClientRect(); return { row: e.closest('${list} .srow')?.querySelector('.srow-title')?.textContent ?? null, what: e.getAttribute('aria-label') ?? e.textContent.trim(), seen: r.top >= s.top - 1 && r.bottom <= s.bottom + 1, ring: e.matches(':focus-visible') }; })()`);
    const names = () => p.eval(`[...document.querySelectorAll('${list} .srow .srow-title')].map((e) => e.textContent)`);
    await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession(${q(ids["Compost smells"])}, { pane: m.workspace.focused() }))`);
    await p.waitFor(`document.querySelector('${list} .srow.active')`);
    await p.eval(`document.querySelector('.sidebar:not(.drawer) .sb-search input').focus()`);
    await key("Tab");
    await key("Tab");
    const into = await on();
    check(into.row === "Compost smells" && into.ring && into.seen, "Tab goes from the sections to the chat on the screen", into);
    const all = await names(), i = all.indexOf("Compost smells");
    await key("ArrowDown");
    const next = await on();
    check(next.row === all[i + 1] && next.ring, "the arrow down goes to the next chat, not to its options", [next, all[i + 1]]);
    // The options stand beside the day while the keyboard is on a row.
    const apart = await p.eval(`(() => { const r = document.activeElement.closest('.srow'), t = r.querySelector('.srow-meta').getBoundingClientRect(), m = r.querySelector('.srow-more'), b = m.getBoundingClientRect(); return { shown: getComputedStyle(m).opacity, day: getComputedStyle(r.querySelector('.srow-meta')).visibility, gap: b.left - t.right }; })()`);
    check(apart.day === "visible" && apart.gap >= 0, "the row's options don't lie on its day", apart);
    await p.shot(`${SHOTS}/list-keys-row.png`, { x: 0, y: 0, width: 300, height: 500 });
    await key("ArrowUp");
    await key("ArrowUp");
    check((await on()).row === all[i - 1], "the arrow up goes back", await on());
    await key("End");
    await sleep(200);
    const end = await on();
    check(end.row === "Garden diary, page 24" && end.ring && end.seen, "End goes to the last chat, and one sees where one is", end);
    await key("Home");
    await sleep(200);
    const home = await on();
    check(home.row === "Reading list" && home.ring && home.seen, "Home goes to the first", home);
    for (let k = 0; k < 20; k++) await key("ArrowDown");
    const down = await on();
    check(down.row === "Garden diary, page 8" || (down.seen && /page \d+$/.test(down.row ?? "")), "twenty times down is twenty chats on, in view", down);
    await key("ArrowRight");
    await p.waitFor(`document.querySelector('.menu-pop .menu-item')`);
    await sleep(200);
    check(await p.eval(`document.activeElement.matches('.menu-pop .menu-item')`), "the arrow to the right opens the row's options");
    await key("Escape");
    await sleep(200);
    check((await on()).row === down.row, "closed, one is on the same row", await on());
    // While somebody goes through it nothing moves under them.
    await rpc("mock_state", { session_id: ids.Bread, ...asks("question", "Rye or wheat?", 5_000) });
    await sleep(300);
    check((await on()).row === down.row && !(await names()).slice(0, 1).includes("Bread"), "a question that comes meanwhile waits with its place in the list", await names());
    await key("Tab");
    const out = await on();
    check(/^Settings/.test(out.what), "Tab leaves the list at once", out);
    await sleep(200);
    check((await p.eval(`document.querySelector('${list}').innerText`)).startsWith("Needs you") || await p.eval(`document.querySelector('${list}').scrollTop > 0`), "…and the question takes its place");
    await key("Tab", 8);
    check(!!(await on()).row, "Shift+Tab leads into it again", await on());
    await key("Tab", 8);
    check(/^Chats/.test((await on()).what), "…and once more to the sections", await on());
    await p.eval(`document.querySelector('.sidebar:not(.drawer) .sb-search input').focus()`);
    await key("Tab");
    await key("Tab");
    await key("ArrowDown");
    const go = await on();
    await p.key("Enter", "Enter", 0, 13);
    await sleep(500);
    check((await p.eval(`document.querySelector('.pane.focused .title-text')?.textContent`)) === go.row, "Enter opens the chat", go);
    check(!p.errors.length, "nothing in the console", p.errors.slice(0, 3));
    close();
    await p.close();
  }
  finish();
});
