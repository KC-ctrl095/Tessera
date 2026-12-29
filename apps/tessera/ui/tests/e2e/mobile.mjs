// Phones, also unfolded: the all-mosaics page by touch (drawer, open chats, pinch, long-press), keeping a
// mosaic on the device from the overview, and the handle between the two tiles on an unfolded phone.
import { SHOTS, SPLIT, check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";

const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => { ${js} })`);
const touch = (p, type, pts) => p.send("Input.dispatchTouchEvent", { type, touchPoints: pts.map(([x, y], id) => ({ x, y, id })) });
const hold = async (p, x, y, ms = 650) => {
  await touch(p, "touchStart", [[x, y]]);
  await sleep(ms);
  await touch(p, "touchEnd", []);
  await sleep(250);
};
const drag = async (p, x0, y0, x1, y1, steps = 8) => {
  await touch(p, "touchStart", [[x0, y0]]);
  for (let k = 1; k <= steps; k++) {
    await touch(p, "touchMove", [[x0 + ((x1 - x0) * k) / steps, y0 + ((y1 - y0) * k) / steps]]);
    await sleep(16);
  }
  await touch(p, "touchEnd", []);
  await sleep(250);
};
const pinchIn = async (p, cx, cy) => {
  await touch(p, "touchStart", [[cx - 120, cy - 120], [cx + 120, cy + 120]]);
  for (let k = 1; k <= 8; k++) {
    const d = 120 - k * 12;
    await touch(p, "touchMove", [[cx - d, cy - d], [cx + d, cy + d]]);
    await sleep(16);
  }
  await touch(p, "touchEnd", []);
  await sleep(400);
};
const shown = (p, sel) => p.eval(`!!document.querySelector(${JSON.stringify(sel)})`);
/** Controls in the tiles whose centre another element takes (a hit area reaching too far, say). */
const OWN_TAPS = `(() => {
  const out = [];
  for (const e of document.querySelectorAll('.pane :is(button, [role=button], a[href], textarea, input)')) {
    const r = e.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (r.width < 4 || r.height < 4 || r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth) continue;
    const cs = getComputedStyle(e);
    if (cs.visibility === 'hidden' || cs.pointerEvents === 'none' || e.closest('[inert], [aria-hidden="true"]')) continue;
    // Scrolled under the tile's header or composer: not on screen to tap.
    const view = e.closest('.transcript, .suggestions')?.getBoundingClientRect();
    if (view && (y < view.top || y > view.bottom || x < view.left || x > view.right)) continue;
    const h = document.elementFromPoint(x, y);
    if (h && !e.contains(h) && !h.closest('.toast, .tooltip, .popover, .jump-latest')) out.push({ el: String(e.className || e.tagName).slice(0, 40), label: (e.getAttribute('aria-label') || e.textContent || '').trim().slice(0, 30), hit: String(h.className || h.tagName).slice(0, 40) });
  }
  return out;
})()`;
const setup = async (p) => {
  await ws(p, `m.openSession('ses_7d3a91e5c4b2', { pane: m.workspace.focused() })`);
  await sleep(400);
  await ws(p, `m.openSession('ses_5a3e8f10c2d9', { beside: true })`);
  await sleep(400);
  await ws(p, `m.switchWorkspace(1); m.openSession('ses_1d9e4b7a0c52')`);
  await sleep(400);
  await ws(p, `m.openSession('ses_a6c3f0e82b19', { beside: true })`);
  await sleep(400);
  await ws(p, `m.switchWorkspace(0); m.focusPane(m.workspace.order()[0])`);
  await sleep(800);
};

run(async () => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const phone = await device();
  await phone.viewport(375, 812, true, 2);
  await signIn(phone, "Phone");
  await setup(phone);
  const active = () => ws(phone, `return m.workspace.active()`);

  // ── the phone's tile header: one slim line on the stone, whole-finger buttons ──
  console.log("— phone look");
  await phone.eval(`document.querySelectorAll('.toast-x').forEach((x) => x.click())`);
  const look = await phone.eval(`(() => {
    const pane = document.querySelector('.pane.focused');
    const head = pane.querySelector('.pane-head'), H = head.getBoundingClientRect();
    const px = (v) => parseFloat(v);
    const btns = [...head.querySelectorAll('.icon-btn')].filter((b) => b.getClientRects().length).map((b) => { const r = b.getBoundingClientRect(); return { w: r.width, h: r.height, t: r.top, b: r.bottom, l: r.left, r: r.right }; });
    const title = pane.querySelector('.pane-head .title-btn'), T = title?.getBoundingClientRect();
    const tcs = title && getComputedStyle(title);
    return {
      h: H.height, head: { t: H.top, b: H.bottom, l: H.left, r: H.right }, btns,
      title: title ? { fs: px(tcs.fontSize), h: T.height, lh: px(tcs.lineHeight) || px(tcs.fontSize) * 1.4 } : null,
    };
  })()`);
  check(look.h >= 44 && look.h <= 60, "the phone's tile header is one slim line", look);
  check(look.btns.length >= 3 && look.btns.every((b) => b.w >= 44 && b.h >= 44 && b.t >= look.head.t - 0.5 && b.b <= look.head.b + 0.5 && b.l >= look.head.l - 0.5 && b.r <= look.head.r + 0.5), "…its buttons keep 44 px targets inside it", look.btns);
  check(look.title && look.title.fs >= 12 && look.title.h <= 44, "…and its title reads in one line", look.title);
  // The first row starts below the header when scrolled to the top.
  const under = await phone.eval(`(() => {
    const pane = document.querySelector('.pane.focused');
    const H = pane.querySelector('.pane-head').getBoundingClientRect(), W = pane.querySelector('.transcript-wrap').getBoundingClientRect();
    const pad = parseFloat(getComputedStyle(pane.querySelector('.transcript-inner')).paddingTop);
    return { head: [H.top, H.bottom], wrap: W.top, first: W.top + pad };
  })()`);
  check(under.wrap >= under.head[1] - 0.5 && under.first >= under.head[1] + 8, "the chat's first row starts below the header", under);
  // Text in a narrow tile: answers are plain text on the tile with room at both sides, your messages
  // have corners that suit several lines, inline code is in one piece on the text's centre line.
  const bub = await phone.eval(`(() => {
    const pane = document.querySelector('.pane.focused');
    const card = pane.querySelector('.transcript-inner .msg-assistant'), cs = getComputedStyle(card);
    const P = pane.getBoundingClientRect(), C = card.getBoundingClientRect();
    const user = pane.querySelector('.msg-user .bubble');
    const chips = [...pane.querySelectorAll('.msg-assistant :not(pre) > code')].filter((c) => c.getClientRects().length).map((c) => {
      const rs = c.getClientRects(), r = rs[0];
      const n = c.previousSibling;
      let off = null;
      if (n && n.nodeType === 3 && n.textContent.trim()) {
        const g = document.createRange();
        g.selectNodeContents(n);
        const ts = [...g.getClientRects()], t = ts[ts.length - 1];
        if (t && Math.abs(t.bottom - r.bottom) < 8) off = r.top + r.height / 2 - (t.top + t.height / 2);
      }
      return { text: c.textContent.slice(0, 24), n: rs.length, w: r.width, all: [...rs].reduce((s, x) => s + x.width, 0), h: r.height, off, line: parseFloat(getComputedStyle(c.parentElement).lineHeight) };
    });
    return { bg: cs.backgroundColor, left: C.left - P.left, right: P.right - C.right, user: user ? parseFloat(getComputedStyle(user).borderTopLeftRadius) : null, chips };
  })()`);
  check(bub.bg === "rgba(0, 0, 0, 0)" && bub.left >= 14 && bub.right >= 14, "answers on a phone: plain text on the tile, with room at both sides", bub);
  check(bub.user !== null && bub.user <= 18, "…your messages' corners suit several lines", bub.user);
  // Short chips (the whole chip, not just its first line) never break inside.
  const short = bub.chips.filter((c) => c.all < 200);
  check(short.length >= 2 && short.every((c) => c.n === 1), "…short inline code stays in one piece", short);
  const near = bub.chips.filter((c) => c.off !== null);
  check(near.length >= 1 && near.every((c) => Math.abs(c.off) <= 1 && c.h <= c.line), "…on the text's centre line, within its line", near);
  // Whole-finger hit areas never take a neighbour's tap: every visible control's centre is its own.
  const ownTaps = await phone.eval(OWN_TAPS);
  check(ownTaps.length === 0, "every control in the chat takes the tap at its own centre", ownTaps);

  // ── all mosaics, from the drawer ──
  console.log("— phone");
  let b = await phone.box(`[data-pane-id] .head-menu`);
  await phone.tap(b.cx, b.cy);
  await sleep(500);
  b = await phone.box(`.sb-ws-all`);
  check(!!b, "the drawer's Mosaics row has “All”");
  await phone.tap(b.cx, b.cy);
  await sleep(500);
  check(await shown(phone, ".mosaics-page"), "…which opens the all-mosaics page");
  check((await phone.eval(`document.querySelectorAll('.mosaics-page .mz-card[data-ws]').length`)) === 2, "…both mosaics");
  check(await phone.eval(`(() => { const r = document.querySelector('.mosaics-page .mz-card').getBoundingClientRect(); return r.width > 300; })()`), "…as big cards");
  await phone.shot(`${SHOTS}/mosaics-page-phone.png`);
  b = await phone.box(`.mz-card[data-ws="1"] .mz-preview`);
  await phone.tap(b.cx, b.cy);
  await sleep(500);
  check((await active()) === 1 && !(await shown(phone, ".mosaics-page")), "tapping a mosaic goes into it", await active());

  // ── the chat's menu leads to the other open chats (the header has no button of its own for them) ──
  const openChats = async (p = phone) => {
    const t = await p.box(`.pane.focused .title-menu`);
    await p.tap(t.cx, t.cy);
    await p.waitFor(`document.querySelector('.tile-opts:not(.tile-opts-loading)')`, 8000);
    const r = await p.eval(`(() => { const e = [...document.querySelectorAll('.tile-opts .act-btn')].find((x) => x.querySelector('.menu-label').textContent === 'Open chats'); if (!e) return null; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { cx: r.x + r.width / 2, cy: r.y + r.height / 2, h: r.height, n: +e.querySelector('.opt-line-value').textContent }; })()`);
    if (r) await p.tap(r.cx, r.cy);
    await sleep(500);
    return r;
  };
  check(!(await phone.eval(`document.querySelectorAll('.pane.focused .pane-head [aria-label^="All tiles"]').length`)), "no button for the tiles in a phone's header");
  const chats = await openChats();
  check(chats?.h >= 44 && chats.n === (await ws(phone, `return m.workspace.order().length`)) && chats.n > 1, "“Open chats” in the chat's menu, a finger high, says how many there are", chats);
  check(await shown(phone, ".overview:not(.mosaics-page)") && !(await shown(phone, ".mosaics-page")), "…and opens them as cards");
  await phone.eval(`history.back()`);
  await sleep(400);
  check(!(await shown(phone, ".overview")), "the back gesture closes them");
  await openChats();
  // Its mosaics row leads up to all mosaics, and back down.
  b = await phone.box(`.overview-mosaics .mosaic-chip.all`);
  await phone.tap(b.cx, b.cy);
  await sleep(400);
  check(await shown(phone, ".mosaics-page") && !(await shown(phone, ".overview:not(.mosaics-page)")), "the overview's “All” chip leads to all mosaics");
  await phone.eval(`history.back()`);
  await sleep(400);
  check(!(await shown(phone, ".overview")) && (await phone.eval(`location.href.startsWith('http') && document.querySelectorAll('.pane').length > 0`)), "back from there returns to the tile (still in the app)");
  await openChats();
  // Pinching in on the overview zooms out to the mosaics.
  await pinchIn(phone, 187, 450);
  check(await shown(phone, ".mosaics-page") && !(await shown(phone, ".overview:not(.mosaics-page)")), "pinching in on the overview opens all mosaics");
  // Long-press a card: its options.
  b = await phone.box(`.mz-card[data-ws="1"] .mz-preview`);
  await hold(phone, b.cx, b.cy);
  const opts = await phone.eval(`[...document.querySelectorAll('.menu-item .menu-label')].map(e => e.textContent)`);
  check(["Rename…", "Delete mosaic…"].every((x) => opts.includes(x)) && !opts.includes("Only on this device"), "long-pressing a card offers rename and delete (a phone's row is its own anyway)", opts);
  await phone.shot(`${SHOTS}/mosaics-page-menu-phone.png`);
  await phone.eval(`history.back()`);
  await sleep(300);
  b = await phone.box(`.mz-card[data-ws="0"] .mz-preview`);
  await phone.tap(b.cx, b.cy);
  await sleep(400);
  check((await active()) === 0, "…and a tap picks one", await active());

  // ── spawn a tile on the phone: New at the top right of the tile on screen, the same menu as on computers ──
  const visBox = (p, sel) => p.eval(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find(e => { const r = e.getBoundingClientRect(); return r.width && r.left >= 0 && r.right <= innerWidth; }); if (!e) return null; const r = e.getBoundingClientRect(); return { cx: r.x + r.width / 2, cy: r.y + r.height / 2 }; })()`);
  await sleep(600);
  await phone.eval(`document.querySelectorAll('.toast-x').forEach((x) => x.click())`);
  await sleep(300);
  const head = await phone.eval(`(() => { const h = [...document.querySelectorAll('.pane-head')].find((e) => { const r = e.getBoundingClientRect(); return r.width && r.left >= 0 && r.right <= innerWidth; }); if (!h) return null; const n = h.querySelector('.head-new'); const r = n?.getBoundingClientRect(); return { new: !!n, right: r ? innerWidth - r.right : null, close: !!h.querySelector('.head-close') }; })()`);
  check(head?.new && head.right < 16 && head.close, "the tile on screen has New at the top right and its close X alongside", head);
  b = await visBox(phone, `.pane .head-new`);
  const wasOpen = await ws(phone, `return m.workspace.order().length`), wasAt = await ws(phone, `const id = m.workspace.focused(); return { id, chat: m.workspace.panes[id].content.sessionId }`);
  await phone.tap(b.cx, b.cy);
  await sleep(700);
  const newOne = await ws(phone, `const id = m.workspace.focused(); return { id, chat: m.workspace.panes[id].content.type === 'chat' && !m.workspace.panes[id].content.sessionId, n: m.workspace.order().length, menu: !!document.querySelector('.menu-pop') }`);
  check(newOne.chat && !!wasAt.chat && newOne.id !== wasAt.id && newOne.n === wasOpen + 1 && !newOne.menu && (await ws(phone, `return m.workspace.panes['${wasAt.id}']?.content.sessionId`)) === wasAt.chat, "a press on it is a new chat on a page of its own, the one that was open stays", { newOne, wasAt, wasOpen });
  await ws(phone, `m.closePane()`);
  await sleep(500);
  b = await visBox(phone, `.pane .head-new`);
  await phone.hold(b.cx, b.cy);
  await phone.waitFor(`document.querySelector('.menu-pop .menu-item')`, 3000).catch(() => {});
  await sleep(300);
  const kinds = await phone.eval(`[...document.querySelectorAll('.menu-item .menu-label')].map(e => e.textContent)`);
  await phone.shot(`${SHOTS}/spawn-menu-phone.png`);
  check(JSON.stringify(kinds) === JSON.stringify(["Chat", "Private chat", "Note", "Web view", "More"]), "the phone's New menu is the computer's (no image, no web app)", kinds);
  check(await phone.eval(`!document.querySelector('.menu-pop')?.classList.contains('as-sheet')`), "…a compact menu, not a big sheet");
  b = await phone.eval(`(() => { const e = [...document.querySelectorAll('.menu-item')].find(e => e.textContent.includes('Note')); const r = e.getBoundingClientRect(); return { cx: r.x + r.width / 2, cy: r.y + r.height / 2 }; })()`);
  await phone.tap(b.cx, b.cy);
  await sleep(1500);
  const cur = await ws(phone, `return m.workspace.focused()`);
  const kind = await ws(phone, `return m.workspace.panes['${cur}']?.content.type`);
  check(kind === "note", "a note tile is made and brought on screen", kind);
  check(await phone.eval(`(() => { const e = document.querySelector('[data-pane-id="${cur}"]'); const r = e.getBoundingClientRect(); return r.left >= -1 && r.right <= innerWidth + 1; })()`), "…in view");
  await phone.shot(`${SHOTS}/note-tile-phone.png`);
  // Settings, full screen: square to the screen, solid (nothing of the tile shows through), and every
  // row of a group a whole finger to tap.
  await phone.eval(`__mod('lib/ui.ts').then(u => u.openSettings())`);
  await phone.waitFor(`document.querySelector('.settings-layout .settings-tab')`, 20000);
  await phone.waitFor(`document.querySelector('.modal.settings').getAnimations().every((a) => a.playState === 'finished')`, 4000).catch(() => {});
  const sheet = await phone.eval(`(() => {
    const m = document.querySelector('.modal.settings'), cs = getComputedStyle(m), r = m.getBoundingClientRect();
    const rows = [...document.querySelectorAll('.settings-group-rows .settings-tab')].map((e) => e.getBoundingClientRect().height);
    const alpha = (c) => { const v = c.match(/[\\d.]+/g) || []; return v.length > 3 ? Number(v[3]) : 1; };
    return { full: r.left === 0 && r.top === 0 && r.width === innerWidth && r.height === innerHeight, radius: cs.borderTopLeftRadius, blur: cs.backdropFilter, bg: cs.backgroundColor, opaque: alpha(cs.backgroundColor) === 1, rows };
  })()`);
  check(sheet.full && sheet.radius === "0px", "Settings fills the phone's screen with square corners", sheet);
  check(sheet.blur === "none" && sheet.opaque, "…solid, nothing of the tile behind shows through", sheet);
  check(sheet.rows.length >= 6 && sheet.rows.every((h) => h >= 44), "…every row a whole finger to tap", sheet.rows);
  await phone.shot(`${SHOTS}/settings-phone.png`);
  await phone.eval(`history.back()`);
  await sleep(400);
  // …and on a new chat, with the last chats over its box: each row takes its own tap.
  await ws(phone, `m.newChat({ newPane: false })`);
  await sleep(700);
  const freshTaps = await phone.eval(OWN_TAPS);
  const last = await phone.eval(`document.querySelectorAll('.pane.focused .recent-row').length`);
  check(last >= 2 && freshTaps.length === 0, "a new chat's rows and buttons each take their own tap", { last, freshTaps });
  console.log("phone errors:", phone.errors);
  check(!phone.errors.length, "no page errors (phone)");
  await phone.close();

  // ── keep a mosaic on this device, from the overview's menu (a tablet's split screen: a tablet shares its tiles) ──
  console.log("— split screen");
  const split = await device();
  await split.viewport(375, 812, true, 2, SPLIT);
  await signIn(split, "Split screen");
  await setup(split);
  await openChats(split);
  b = await split.box(`.overview:not(.mosaics-page) .overview-head [aria-label^="Options for Mosaic"]`);
  await split.tap(b.cx, b.cy);
  await sleep(400);
  await split.clickText(".menu-item", "Only on this device");
  await sleep(500);
  check(await ws(split, `return m.workspace.localOf(0)`), "“Only on this device” from the overview's menu");
  check(await shown(split, ".overview-local") && (await shown(split, `.mosaic-chip .mosaic-chip-lock`)), "the overview says so (title and chip)");
  await split.shot(`${SHOTS}/overview-local-split.png`);
  // The toast (with its Undo) sits over the header there: dismiss it first.
  await split.eval(`document.querySelectorAll('.toast-x').forEach((x) => x.click())`);
  await sleep(300);
  await split.shot(`${SHOTS}/overview-local-split2.png`);
  b = await split.box(`.overview-head [aria-label^="Options for Mosaic"]`);
  await split.tap(b.cx, b.cy);
  await sleep(400);
  await split.shot(`${SHOTS}/overview-menu-split.png`);
  await split.clickText(".menu-item", "Only on this device");
  await sleep(500);
  check(!(await ws(split, `return m.workspace.localOf(0)`)), "…and off again");
  await split.eval(`history.back()`);
  await sleep(300);
  check(!split.errors.length, "no page errors (split screen)", split.errors);
  await split.close();

  // ── an unfolded phone: two tiles and the handle between them ──
  console.log("— fold");
  const fold = await device();
  await fold.viewport(673, 841, true, 2.625);
  await signIn(fold, "Fold");
  await sleep(1200);
  await ws(fold, `m.switchWorkspace(0); m.focusPane(m.workspace.order()[0])`);
  await sleep(600);
  check((await ws(fold, `return m.workspace.mode()`)) === "dual", "an unfolded Fold shows two tiles side by side");
  // Its top bar is the desktop's: all mosaics, and no extra button for managing one mosaic's tiles.
  check(await shown(fold, `.topbar [aria-label="All mosaics"]`), "the Fold's top bar has “All mosaics”");
  check(!(await shown(fold, `.topbar [aria-label^="All tiles"]`)), "…and no separate mosaic-managing button next to it");
  const h = await fold.box(`.dual-handle`);
  check(!!h && Math.abs(h.cx - 673 / 2) < 3, "the handle sits between them, in the middle", h);
  const grip = await fold.box(`.dual-grip`);
  await drag(fold, grip.cx, grip.cy, grip.cx + 110, grip.cy + 6);
  const r = await ws(fold, `return m.workspace.dualRatio()`);
  check(Math.abs(r - (0.5 + 110 / 673)) < 0.02, "dragging it gives the left tile more room", r);
  const [L, R] = await ws(fold, `return m.workspace.order().slice(0, 2)`);
  const wl = (await fold.box(`[data-pane-id="${L}"]`)).w;
  const wr = (await fold.box(`[data-pane-id="${R}"]`)).w;
  check(wl > wr + 150, "…and the tiles follow", { wl, wr });
  check((await ws(fold, `return m.workspace.order().indexOf(m.workspace.focused())`)) === 0, "dragging the handle doesn't swipe to another tile");
  await fold.shot(`${SHOTS}/fold-handle.png`);
  await fold.reload(2500);
  await sleep(800);
  check(Math.abs((await ws(fold, `return m.workspace.dualRatio()`)) - r) < 0.001, "the split stays after a reload");
  const g2 = await fold.box(`.dual-grip`);
  // tap() waits 150 ms after each touch for menus to settle. Together with
  // the gap and slow software rendering that can exceed the handle's 320 ms
  // double-tap window on a software-rendering host. Send the actual gesture, not two settled taps.
  for (let i = 0; i < 2; i++) {
    await touch(fold, "touchStart", [[g2.cx, g2.cy]]);
    await sleep(40);
    await touch(fold, "touchEnd", []);
    if (i === 0) await sleep(80);
  }
  await sleep(400);
  check(Math.abs((await ws(fold, `return m.workspace.dualRatio()`)) - 0.5) < 0.001, "a double-tap evens it out");
  // Held ends: it never gets narrower than a usable tile.
  const g3 = await fold.box(`.dual-grip`);
  await drag(fold, g3.cx, g3.cy, 130, g3.cy); // (further on, that tile goes and the other one gets the screen: pair.mjs)
  const rMin = await ws(fold, `return m.workspace.dualRatio()`);
  check(rMin >= 0.29 && rMin < 0.31, "it stops where a tile would get too narrow", rMin);
  await ws(fold, `m.setDualRatio(0.5)`);
  // Swiping from a tile's content still moves between tiles.
  await ws(fold, `m.openSession('ses_91d0c3e7a8b2', { beside: true })`);
  await sleep(600);
  await ws(fold, `m.focusPane(m.workspace.order()[0])`);
  await sleep(600);
  await drag(fold, 520, 600, 200, 605, 10);
  await sleep(500);
  check((await ws(fold, `return m.workspace.order().indexOf(m.workspace.focused())`)) >= 1, "a swipe on a tile still moves along");
  await fold.eval(`__mod('lib/mosaicsPage.ts').then(m => m.openMosaics())`);
  await sleep(500);
  const fresh = await fold.eval(`[...document.querySelectorAll('.mosaics-page button')].filter((b) => /New mosaic/.test(b.textContent + b.ariaLabel)).map((b) => { const r = b.getBoundingClientRect(), y = r.top + r.height / 2, x = r.left + r.width / 2; return { tall: [-21, 21].every((d) => b.contains(document.elementFromPoint(x, y + d))), right: r.right <= innerWidth, head: !!b.closest('.overview-head') }; })`);
  check(fresh.length === 1 && fresh[0].head && fresh[0].right && fresh[0].tall, "one way to make a new mosaic, at the top, a finger high", fresh);
  await fold.shot(`${SHOTS}/mosaics-page-fold.png`);
  // Managing a mosaic happens on that page: its ⋯ has everything the old button's page had for it.
  const more = await fold.box(`.mz-card[data-ws="0"] .mz-more`);
  await fold.tap(more.cx, more.cy);
  await fold.waitFor(`document.querySelector('.menu-pop .menu-item')`, 3000).catch(() => {});
  const mzOpts = await fold.eval(`[...document.querySelectorAll('.menu-item')].map(e => e.textContent)`);
  check(["Open", "Tiles", "Rename", "Only on this device", "Delete mosaic"].every((k) => mzOpts.some((x) => x.includes(k))), "the mosaics page's ⋯ opens, shows the tiles, renames, keeps on this device and deletes a mosaic", mzOpts);
  await fold.clickText(".menu-item", "Tiles");
  await sleep(500);
  check((await shown(fold, ".overview:not(.mosaics-page)")) && !(await shown(fold, ".mosaics-page")), "…“Tiles” shows its tiles as cards (rearrange, move, close)");
  await fold.shot(`${SHOTS}/overview-fold.png`);
  // An unfolded phone keeps the suggestions of a new chat: each takes its own tap too.
  await fold.eval(`history.back()`);
  await sleep(400);
  await ws(fold, `m.newWorkspace(); m.newChat()`);
  await sleep(700);
  const foldTaps = await fold.eval(OWN_TAPS), chips = await fold.eval(`document.querySelectorAll('.pane.focused .suggestion').length`);
  check(chips >= 2 && foldTaps.length === 0, "a new chat's suggestions and buttons each take their own tap", { chips, foldTaps });
  console.log("fold errors:", fold.errors);
  check(!fold.errors.length, "no page errors (Fold)");
  finish();
});
