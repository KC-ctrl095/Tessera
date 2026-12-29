// Small things on a phone: the model menu doesn't raise the keyboard until its search is tapped; on the
// folded phone New is at the top right; Close is in its single-line header and sheet;
// attach menu follows its button when the keyboard goes away; a message that waits, in the chat or for after the turn, is edited whole;
// reasoning sent in several parts (some empty) reads as one "Thinking" row, live and after.
import { SHOTS, check, device, finish, mock, openLive, run, signIn, sleep, unfold, wsClient } from "./cdp.mjs";
import { hitTarget } from "./target-input.mjs";

const SID = "ses_7d3a91e5c4b2"; // "Add a /healthz endpoint"
const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => { ${js} })`);
const open = (p, sid) => ws(p, `return m.openSession('${sid}', { pane: m.workspace.focused() })`);
const count = (p, sel) => p.eval(`document.querySelectorAll(${JSON.stringify(sel)}).length`);
/** The element on screen (pages to the side don't count) matching `sel`. */
const vis = (p, sel) =>
  p.eval(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((e) => { const r = e.getBoundingClientRect(); return r.width && r.left >= 0 && r.right <= innerWidth + 1; }); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, b: r.bottom, r: r.right, cx: r.x + r.width / 2, cy: r.y + r.height / 2, op: getComputedStyle(e).opacity }; })()`);

async function send(p, msg) {
  await p.eval(`document.querySelector('.pane.focused .composer textarea').focus()`);
  await p.type(msg);
  await p.click(".pane.focused .send-btn:not(.stop):not(.rec-stop)");
}

run(async () => {
  for (const theme of ["dark", "light"]) {
    console.log(`— folded phone (${theme})`);
    await mock("/__mock/reset");
    await mock("/__mock/mosaics/reset");
    const p = await device();
    await p.viewport(344, 882, true, 3);
    await signIn(p, `Phone fixes ${theme}`);
    await p.theme(theme);
    await open(p, SID);
    await sleep(900);

    // Single-line headers have New and Close; the title also offers Close in its sheet.
    check((await count(p, ".pane-head .head-new")) >= 1 && !!(await vis(p, ".pane.focused .head-close")), `${theme}: the tile on screen has New and a visible Close`);
    const oneLine = await p.eval(`(() => { const h=document.querySelector('.pane.focused .pane-head'); const r=h.getBoundingClientRect(); const c=h.querySelector('.head-close'); const cr=c.getBoundingClientRect(); const hit=document.elementFromPoint(cr.x+cr.width/2,cr.y+cr.height/2); return !h.querySelector('.model-sub,.head-sub') && r.height<60 && (hit===c || c.contains(hit)); })()`);
    check(oneLine, `${theme}: the phone header stays one line and Close is tappable`);
    let b = await vis(p, ".pane-head .head-new");
    check(!!b && 344 - b.r < 16, `${theme}: …at the top right`, b);
    await p.shot(`${SHOTS}/phone-fixes-header-${theme}.png`);
    check(!(await vis(p, ".drawer .sb-toggle")), `${theme}: the drawer's close control is off screen while the drawer is closed`);
    const had = await ws(p, `return m.workspace.order().length`);
    await p.hold(b.cx, b.cy);
    await p.waitFor(`document.querySelector('.menu-pop .menu-item')`, 3000).catch(() => {});
    await sleep(250);
    check((await ws(p, `return m.workspace.order().length`)) === had, `${theme}: …held, it makes no chat but opens its menu`);
    const labels = await p.eval(`[...document.querySelectorAll('.menu-pop .menu-label')].map((e) => e.textContent)`);
    check(["Chat", "Private chat", "Note", "Web view", "More"].every((l) => labels.includes(l)), `${theme}: …offering a chat, a private chat, a note, a web view and More`, labels);
    const menu = await vis(p, ".menu-pop");
    check(!!menu && menu.h < 600 && menu.r <= 344, `${theme}: …as a compact menu, not a sheet`, menu);
    await p.shot(`${SHOTS}/phone-fixes-new-${theme}.png`);
    /** What the tile on the screen shows, and how many there are. */
    const stands = () => ws(p, `const id = m.workspace.focused(); return JSON.stringify({ id, chat: m.workspace.panes[id].content.sessionId, n: m.workspace.order().length })`);
    const before = await stands();
    b = await p.eval(`(() => { const e = [...document.querySelectorAll('.menu-pop .menu-item')].find((x) => x.querySelector('.menu-label')?.textContent === 'Chat'); const r = e.getBoundingClientRect(); return { cx: r.x + r.width / 2, cy: r.y + r.height / 2 }; })()`);
    await p.tap(b.cx, b.cy);
    await sleep(700);
    const fresh = await stands(), [was, now] = [before, fresh].map((x) => JSON.parse(x));
    check(was.chat === SID && now.chat === null && now.id !== was.id && now.n === was.n + 1, `${theme}: Chat makes a new chat on a page of its own, the one that is open stays`, { was, now });
    // Its sheet (the title), once it has slid into view: Back puts it away, and closing has one place, the X beside it.
    await sleep(600);
    b = await vis(p, ".pane.focused .title-menu");
    await p.tap(b.cx, b.cy);
    await p.waitFor(`document.querySelector('.tile-opts:not(.tile-opts-loading)')`, 3000).catch(() => {});
    await sleep(250);
    await p.shot(`${SHOTS}/phone-fixes-sheet-${theme}.png`);
    const listed = await p.eval(`[...document.querySelectorAll('.tile-opts .menu-label')].map((e) => e.textContent)`);
    check(listed.length > 2 && !listed.includes("Close"), `${theme}: the chat's sheet has no second Close`, listed);
    await p.eval(`history.back()`);
    await p.waitFor(`!document.querySelector('.tile-opts')`, 3000).catch(() => {});
    check(!(await p.eval(`!!document.querySelector('.tile-opts')`)) && (await stands()) === fresh, `${theme}: Back closes the sheet and nothing else`);
    await p.eval(`history.back()`);
    await sleep(500);
    check((await stands()) === before, `${theme}: …and pressed again it leads to the chat that was open`, { before, now: await stands() });
    b = await vis(p, ".pane.focused .head-close");
    check(!!b && b.w >= 44 && b.h >= 44, `${theme}: the X in the header is a finger's size`, b);
    if (b) await p.tap(b.cx, b.cy);
    await sleep(700);
    const after = { chat: await ws(p, `return m.paneShowing('${SID}')`), fresh: await p.eval(`!!document.querySelector('.pane.focused .hero-title') && !document.querySelector('.pane.focused .head-close')`) };
    if (after.chat || !after.fresh) await p.shot(`${SHOTS}/phone-fixes-x-${theme}.png`);
    check(!after.chat && after.fresh, `${theme}: …and closes the tile: a new chat's page stands there, with nothing to close`, { after, dialog: await p.eval(`document.querySelector('.modal, [role=dialog]')?.textContent?.slice(0, 120) ?? null`) });
    await open(p, SID);
    await sleep(400);

    // ── the model menu: no keyboard until the search is tapped ──
    await ws(p, `m.focusPane(m.workspace.order()[0])`);
    await sleep(400);
    await p.eval(`__mod('lib/bus.ts').then((b) => __mod('lib/workspace.ts').then((w) => b.paneAction(w.workspace.focused(), 'model')))`);
    await p.waitFor(`document.querySelector('.model-menu') && !document.querySelector('.model-menu')?.textContent.includes('Loading models')`, 3000);
    await sleep(350);
    check(!(await p.eval(`document.activeElement?.matches('input, textarea')`)), `${theme}: opening the model menu doesn't raise the keyboard`);
    check(await p.eval(`!!document.querySelector('.model-menu .model-group')`), `${theme}: providers are grouped on opening`);
    b = await vis(p, ".model-menu .menu-search input");
    check(!!b, `${theme}: search is visible immediately`);
    await p.tap(b.cx, b.cy);
    await sleep(200);
    check(await p.eval(`document.activeElement?.matches('.model-menu .menu-search input')`), `${theme}: …and a tap on it gives it the keyboard`);
    await p.shot(`${SHOTS}/phone-fixes-model-${theme}.png`);
    await p.eval(`history.back()`);
    await sleep(400);

    // ── the attach menu follows its button when the keyboard goes away ──
    // The keyboard is up: the app is as tall as what's left (App.tsx trackViewport sets --app-h).
    await p.eval(`document.documentElement.style.setProperty('--app-h', '520px')`);
    await sleep(300);
    b = await vis(p, ".pane.focused .composer .comp-btn[aria-haspopup='menu']");
    await p.tap(b.cx, b.cy);
    await p.waitFor(`document.querySelector('.attach-pop')`, 3000);
    await sleep(250);
    // The keyboard goes: the app is full height again and the composer drops to the bottom.
    await p.eval(`document.documentElement.style.setProperty('--app-h', '882px'); visualViewport.dispatchEvent(new Event('resize'))`);
    await sleep(500);
    const btn = await vis(p, ".pane.focused .composer .comp-btn[aria-haspopup='menu']");
    const pop = await vis(p, ".attach-pop");
    check(!!btn && !!pop && btn.y > 700 && Math.abs(pop.b + 6 - btn.y) <= 3, `${theme}: the attach menu stays on its button`, { btn, pop });
    await p.shot(`${SHOTS}/phone-fixes-attach-${theme}.png`);
    await p.eval(`history.back()`);
    await sleep(300);

    // ── reasoning in parts reads as one row ──
    await send(p, "think in parts about the timeout");
    // Reasoning being written goes into the running turn's live line: open it to see the row.
    await openLive(p, ".pane.focused", 6000);
    await p.waitFor(`document.querySelector('.pane.focused .thinking.live')`, 6000).catch(() => {});
    await sleep(2500);
    const live = await count(p, ".pane.focused .thinking.live");
    check(live === 1, `${theme}: while it thinks, one Thinking row (${live})`);
    await p.waitFor(`!document.querySelector('.pane.focused .thinking.live, .pane.focused .composer .send-btn.stop')`, 20000).catch(() => {});
    await sleep(800);
    // The finished reply is folded into one line: open it to look at its reasoning.
    await unfold(p);
    // The rows of that reply: from its question to the next message of the user's.
    const turn = `(() => { const items = [...document.querySelectorAll('.pane.focused .item')]; const i = items.findIndex((e) => e.querySelector('.msg-user') && e.textContent.includes('think in parts about the timeout')); if (i < 0) return []; const out = []; for (const e of items.slice(i + 1)) { if (e.querySelector('.msg-user')) break; out.push(...e.querySelectorAll('.thinking')); } return out; })()`;
    const n = await p.eval(`${turn}.length`);
    check(n === 1, `${theme}: after the reply, one block for its reasoning (${n})`);
    // Its first line stands in the row and goes on under it when it is opened: all of it, each part once.
    const body = await p.eval(`(async () => { const t = ${turn}[0]; if (!t) return null; if (t.querySelector('.thinking-head').getAttribute('aria-expanded') === 'false') t.querySelector('.thinking-head').click(); await new Promise((r) => setTimeout(r, 300)); return ['.thinking-preview', '.thinking-body'].map((s) => t.querySelector(s)?.textContent.trim() ?? '').join('\\n'); })()`);
    const parts = ["the errors start right after the deploy", "the new timeout is far too short"];
    check(!!body && parts.every((s) => body.split(s).length === 2) && body.indexOf(parts[0]) < body.indexOf(parts[1]), `${theme}: …holding both parts, each once and in order`, body);

    // ── a message sent into the work is edited whole: while it waits in the chat, and as a card for after this turn ──
    const c = await wsClient(`phone-fixes ${theme}`);
    await c.rpc("mock_composer", { hold_step: SID });
    await p.waitFor(`document.querySelector('.pane.focused .composer .send-btn.stop')`, 4000);
    const long = `${"Please also check the retry logic and the backoff. ".repeat(6)}\nAnd a second line at the end.`;
    await p.eval(`document.querySelector('.pane.focused .composer textarea').focus()`);
    await p.type(long);
    await p.click(".pane.focused .send-btn:not(.stop):not(.rec-stop)");
    // Until the agent reads it, it waits in the chat: held, its menu brings all of it back into the message box.
    const waits = `[...document.querySelectorAll('.pane.focused .msg-user:not([data-seq], .pending)')].find((e) => e.textContent.includes('And a second line at the end.'))`;
    await p.waitFor(waits, 3000);
    const at = await p.eval(`(() => { const e = ${waits}.querySelector('.bubble'); e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(), x = r.right - 12, on = []; for (let y = Math.max(0, r.top) + 4; y < Math.min(innerHeight, r.bottom); y += 4) if (e.contains(document.elementFromPoint(x, y))) on.push(y); return { x, y: on[on.length >> 1] ?? -1 }; })()`);
    await p.send("Page.bringToFront");
    await p.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] });
    await sleep(650);
    await p.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    const edit = `[...document.querySelectorAll('.menu-item')].find((e) => e.innerText.trim() === 'Edit')`;
    await p.waitFor(edit, 3000);
    await sleep(350);
    await hitTarget(p, edit, true, `${theme}: Edit in a waiting message's menu`);
    await p.waitFor(`document.querySelector('.pane.focused .composer textarea').value && !${waits}`, 3000).catch(() => {});
    const back = await p.eval(`document.querySelector('.pane.focused .composer textarea').value`);
    check(back === long.trim() && !(await p.eval(`!!${waits}`)), `${theme}: a waiting message comes back into the message box with all of it`, { len: back.length, want: long.trim().length });
    // Queued for after this turn it is a card at the message box.
    await hitTarget(p, `document.querySelector('.pane.focused [aria-label="Queue after this turn"]')`, true, `${theme}: queue after this turn`);
    await p.waitFor(`document.querySelector('.pane.focused .qcard')`, 3000);
    b = await vis(p, ".pane.focused .qcard .qbtn[aria-label='Edit']");
    await p.tap(b.cx, b.cy);
    await sleep(300);
    const val = await p.eval(`document.querySelector('.pane.focused .qinput')?.value ?? null`);
    check(val === long.trim(), `${theme}: editing a queued message starts from all of it`, { len: val?.length, want: long.trim().length });
    const card = await vis(p, ".pane.focused .qcard.editing");
    const field = await vis(p, ".pane.focused .qinput");
    check(!!card && !!field && field.w >= card.w - 30, `${theme}: …in a field as wide as the card`, { card: card?.w, field: field?.w });
    await p.shot(`${SHOTS}/phone-fixes-queue-edit-${theme}.png`);
    await p.clickText(".pane.focused .qbtn", "Cancel");
    await c.rpc("mock_composer", { release_step: SID });
    await p.waitFor(`!document.querySelector('.pane.focused .qcard')`, 15000).catch(() => {});
    c.ws.close();

    // ── Settings → Devices doesn't pan sideways; what agents did has its own section ──
    const noSide = () => p.eval(`(() => { const b = document.querySelector('.settings-body'); return !!b && [...b.querySelectorAll('*')].every((e) => e.getBoundingClientRect().right <= innerWidth + 1) && b.scrollWidth <= b.clientWidth + 1 && b.scrollLeft === 0; })()`);
    await p.eval(`__mod('lib/ui.ts').then((m) => m.openSettings('devices'))`);
    await p.waitFor(`document.querySelector('.dev-item')`, 5000);
    await sleep(500);
    await p.eval(`[...document.querySelectorAll('.dev-item')].find((li) => li.querySelector('.dev-name').textContent.startsWith('Desktop')).querySelector('.dev-row').click()`);
    await sleep(500);
    check(await noSide(), `${theme}: Devices, a machine open: nothing runs off the side`);
    await p.shot(`${SHOTS}/phone-fixes-devices-${theme}.png`);
    await p.clickText(".dev-details button", "Activity");
    await p.waitFor(`document.querySelector('.act-row')`, 4000).catch(() => {});
    await sleep(500);
    const acts = await p.eval(`[...document.querySelectorAll('.act-row')].map((r) => r.textContent)`);
    check(acts.length >= 3 && acts.some((t) => /cargo build --release/.test(t)), `${theme}: Activity lists what agents did`, acts);
    check(await noSide(), `${theme}: …and nothing runs off the side`);
    b = await vis(p, ".act-row");
    const h0 = b.h;
    await p.tap(b.cx, b.cy);
    await sleep(250);
    check(await p.eval(`document.querySelector('.act-row').getAttribute('aria-expanded') === 'true'`), `${theme}: a tap opens a row`, { h0 });
    await p.shot(`${SHOTS}/phone-fixes-activity-${theme}.png`);
    await p.eval(`__mod('lib/ui.ts').then((m) => m.setSettingsTab(null))`);
    await sleep(300);
    check(p.errors.length === 0, `${theme}: no page errors`, p.errors);
    await p.close();
  }

  // ── unfolded: every tile has its close X ──
  console.log("— unfolded");
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const f = await device();
  await f.viewport(841, 701, true, 2.625);
  await signIn(f, "Phone fixes fold");
  await open(f, SID);
  await ws(f, `m.openSession('ses_5a3e8f10c2d9', { beside: true })`);
  await sleep(900);
  const xs = await f.eval(`[...document.querySelectorAll('[data-pane-id] .head-close')].map((e) => { const r = e.getBoundingClientRect(); return { on: r.width > 0 && r.left >= 0 && r.right <= innerWidth + 1, op: getComputedStyle(e).opacity }; })`);
  check(xs.filter((x) => x.on && x.op === "1").length === 2, "both tiles on screen show their close X", xs);
  await f.shot(`${SHOTS}/phone-fixes-fold.png`);
  check(f.errors.length === 0, "unfolded: no page errors", f.errors);
  await f.close();
  finish();
});
