// The top bar on touch screens (an unfolded phone, a tablet): slim, its controls in proportion (New is
// no bigger than the others), every control 44 px for a finger and beside the next one, a quiet
// mosaic tab, a quiet unread count, and page position in the row rather than over a tile. Phones
// (no top bar) keep one header with New. A desktop keeps its bar.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => { ${js} })`);
const rect = (p, sel) => p.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e || !e.getClientRects().length) return null; const r = e.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; })()`);
/**
 * The area that takes a tap for this control: from its centre outward along both axes, as far as
 * the point still lands on it (its invisible area counts, its neighbours' don't).
 */
const area = (p, sel) =>
  p.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(sel)});
    if (!el || !el.getClientRects().length) return null;
    const r = el.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const mine = (x, y) => { const t = document.elementFromPoint(x, y); return !!t && (t === el || el.contains(t)); };
    if (!mine(cx, cy)) return { w: 0, h: 0, own: false, hit: String(document.elementFromPoint(cx, cy)?.className) };
    const reach = (dx, dy) => { let d = 0; while (d < 80 && mine(cx + dx * (d + 0.5), cy + dy * (d + 0.5))) d += 0.5; return d; };
    // What lights up can be smaller than what takes the tap: a background that ends at the padding.
    const s = getComputedStyle(el), air = s.backgroundClip === 'content-box' ? parseFloat(s.paddingTop) + parseFloat(s.paddingBottom) : 0;
    return { w: reach(-1, 0) + reach(1, 0), h: reach(0, -1) + reach(0, 1), own: true, vw: r.width, vh: r.height - air };
  })()`);
const style = (p, sel, pseudo = null) => p.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const s = getComputedStyle(e, ${JSON.stringify(pseudo)}); return { h: parseFloat(s.height), bg: s.backgroundColor, shadow: s.boxShadow, content: s.content }; })()`);

async function unread(n) {
  const c = await wsClient("unread");
  for (const it of (await c.rpc("list_notification_inbox")).result ?? []) await c.rpc("cancel_notification", { id: it.id });
  for (let i = 0; i < n; i++) await c.rpc("mock_inbox", { add: { kind: "message", title: `Report ${i + 1}`, body: "Nothing changed", source: "job", source_key: `job_${i % 7}` } });
  c.close();
  await sleep(700);
}

const CONTROLS = [
  [".topbar .tb-icon[aria-label='Open sidebar']", "the sidebar button"],
  [".topbar .ws-pill.active", "the mosaic tab"],
  [".topbar .tb-mosaics", "All mosaics"],
  [".topbar .notification-bell", "the bell"],
  [".topbar .tb-new-main", "New chat"],
  [".topbar .tb-new-more", "New's chevron"],
];

run(async () => {
  for (const d of [
    { name: "Fold", w: 750, h: 832, dpr: 2.625 },
    { name: "narrow Fold", w: 673, h: 841, dpr: 2.625 },
    { name: "tablet", w: 1316, h: 822, dpr: 2.25 },
  ]) {
    await mock("/__mock/reset");
    await mock("/__mock/mosaics/reset");
    const p = await device();
    await p.viewport(d.w, d.h, true, d.dpr);
    // A top status bar and an asymmetric side cutout. The shell should account for each only once.
    await p.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 32, left: 12, right: 4 } });
    await signIn(p, `Top bar ${d.name}`);
    await unread(72);
    // Four tiles, as people keep them: the first pair on screen.
    await ws(p, `m.openSession('ses_8c1f2a9d4e70', { pane: m.workspace.focused() })`);
    for (const id of ["ses_7d3a91e5c4b2", "ses_7a1c5e93b2d0", "ses_f01d7e2a9b31"]) await ws(p, `const f = m.workspace.focused(); m.openSession('${id}', { beside: true }); m.focusPane(f)`);
    await ws(p, `m.focusPane(m.workspace.order()[0])`);
    await sleep(1200);
    const tag = d.name;

    // ── slim, in proportion ──
    const bar = await rect(p, ".topbar");
    check(!!bar && bar.h >= 40 && bar.h <= 44, `${tag}: the top bar is slim (${bar?.h} px)`, bar);
    const icon = await area(p, ".topbar .notification-bell"), pencil = await area(p, ".topbar .tb-new-main");
    const fresh = await rect(p, ".topbar .tb-new");
    check(!!pencil && pencil.vh <= 32 && Math.abs(pencil.vh - icon.vh) <= 2, `${tag}: New is as tall as the other controls (${pencil?.vh} vs ${icon?.vh} px)`, { pencil, icon });
    check(!!fresh && fresh.w <= (d.w >= 820 ? 140 : 90), `${tag}: …and compact (${fresh?.w} px wide)`, fresh);
    check(!!fresh && fresh.b <= bar.b && fresh.t >= bar.t, `${tag}: …inside the bar`, { fresh, bar });
    // The emulated screen lays the page out in whole device pixels: an edge may land up to one of them over.
    check(bar.t === 32 && bar.r <= d.w - 4 + 1 / d.dpr && bar.l >= 12, `${tag}: just one system inset above the bar`, bar);
    const ghost = await style(p, '.topbar .tb-new');
    check(ghost.bg === 'rgba(0, 0, 0, 0)' && (await style(p, '.tb-new-more')).shadow === 'none', `${tag}: New is ink, not a filled or divided button`, ghost);
    check(!await rect(p, '.topbar .tb-mosaics span') && await p.eval(`document.querySelector('.topbar .tb-mosaics').getAttribute('aria-label') === 'All mosaics'`), `${tag}: All mosaics has an icon and a spoken name`);
    check(!await rect(p, '.topbar .tb-new-main span'), `${tag}: no extra label beside the pencil`);

    // ── every control a finger's 44 px, its own, without a bigger look ──
    for (const [sel, label] of CONTROLS) {
      // A tablet shows the sidebar itself, so its bar has no sidebar button.
      if (d.w >= 1100 && sel.includes("Open sidebar")) continue;
      const a = await area(p, sel);
      check(!!a && a.own && a.w >= 43.5 && a.h >= 43.5, `${tag}: ${label} takes a 44 px tap (${a?.w}×${a?.h})`, a);
      check(!!a && a.vh <= 32, `${tag}: …while it looks ${a?.vh} px high`, a);
      const r = await rect(p, sel);
      check(Math.abs((r.t + r.b - bar.t - bar.b) / 2) <= 1, `${tag}: ${label} shares the centre line`, r);
    }

    // ── a quiet tab, a quiet count ──
    const tab = await style(p, ".topbar .ws-pill.active");
    check(tab.shadow === "none" && /rgba\(0, 0, 0, 0\)|transparent/.test(tab.bg), `${tag}: the mosaic tab has no box`, tab);
    check((await style(p, ".topbar .ws-pill.active", "::before")).content === "none", `${tag}: …and no line while it is the only mosaic`);
    const badge = await p.eval(`(() => { const b = document.querySelector('.topbar .notification-badge'); const r = b.getBoundingClientRect(); return { text: b.textContent, h: r.height, w: r.width, label: b.closest('button').getAttribute('aria-label') }; })()`);
    check(badge.text === "9+" && badge.h <= 15 && badge.w <= 22, `${tag}: 72 unread shows a small 9+`, badge);
    check(badge.label === "Notifications, 72 unread", `${tag}: …and the button still says how many`, badge.label);

    // The optical edge of the sidebar glyph meets the title. The chevron centres on Close.
    if (d.w < 1100) {
      const dots = await rect(p, '.topbar > .ws-dots');
      const edges = await p.eval(`(() => {
        const bar = document.querySelector('.topbar'), wrap = document.querySelector('.workspace').getBoundingClientRect();
        const tiles = [...document.querySelectorAll('.pane')].filter(p=>{const r=p.getBoundingClientRect(); return r.width && r.left>=wrap.left-1 && r.right<=wrap.right+1}).sort((a,b)=>a.offsetLeft-b.offsetLeft);
        const side = bar.querySelector('[aria-label="Open sidebar"] svg').getBoundingClientRect();
        const close = tiles.at(-1).querySelector('.head-close svg').getBoundingClientRect(), last=bar.querySelector('.tb-new-more svg').getBoundingClientRect();
        return { left: side.left + 2, title: tiles[0].querySelector('.title-text').getBoundingClientRect().left, right: last.x+last.width/2, close: close.x+close.width/2,
          gap: tiles[0].getBoundingClientRect().top-bar.getBoundingClientRect().bottom, expectedGap:parseFloat(getComputedStyle(bar).getPropertyValue('--tile-gap')) };
      })()`);
      console.log(`${tag} rails`, edges);
      check(Math.abs(edges.left - edges.title) <= 2 && Math.abs(edges.right - edges.close) <= 2, `${tag}: the outside glyphs meet the tile header rails within 2 px`, edges);
      check(!!dots && Math.abs((dots.l + dots.r - bar.l - bar.r) / 2) <= 1 && Math.abs((dots.t + dots.b - bar.t - bar.b) / 2) <= 1, `${tag}: page position is centred in both axes in the bar`, {dots, bar});
      check(!!dots && dots.b < bar.b && Math.abs(edges.gap - edges.expectedGap) <= 1 && !await rect(p,'.workspace > .ws-dots'), `${tag}: only normal tile spacing, no pager band`, edges);
      await ws(p,`m.focusPane(m.workspace.order().at(-1))`);
      check(await p.eval(`document.querySelector('.topbar > .ws-dots')?.ariaLabel === 'Tiles 3 and 4 of 4' && document.querySelectorAll('.topbar > .ws-dots .on').length === 2`), `${tag}: the marks follow the pair actually shown`);
      await ws(p,`m.focusPane(m.workspace.order()[0])`);
    }
    const line = await style(p, ".pane.focused", "::before");
    check(line.h > 0 && line.h <= 1, `${tag}: the tile you're in has a fine line on top (${line.h} px)`, line);
    await p.shot(`${SHOTS}/topbar-${tag.replace(/ /g, "-")}.png`, { x: 0, y: 0, width: d.w, height: 120 });

    // ── a few unread: the number itself; two mosaics: a short line under the one you're in ──
    await unread(3);
    check(await p.waitFor(`document.querySelector('.topbar .notification-badge')?.textContent === '3'`, 8000).then(() => true, () => false), `${tag}: 3 unread says 3`);
    await ws(p, `m.switchWorkspace(1); m.openSession('ses_1d9e4b7a0c52')`);
    await sleep(400);
    await ws(p, `m.switchWorkspace(0)`);
    await sleep(600);
    const under = await style(p, ".topbar .ws-pill.active", "::before");
    check(under.content !== "none" && under.h <= 2, `${tag}: with two mosaics, a short line marks the one you're in`, under);
    check((await style(p, ".topbar .ws-pill:not(.active)", "::before")).content === "none", `${tag}: …and only that one`);
    const line2 = await p.eval(`(() => { const t = document.querySelector('.topbar .ws-pill.active'), r = t.getBoundingClientRect(), s = getComputedStyle(t, '::before'), words = document.createRange(), map = t.querySelector('.ws-map'); words.selectNodeContents(t.querySelector('.ws-num')); const w = words.getBoundingClientRect(); return { from: r.left + parseFloat(s.left) - w.left, to: r.right - parseFloat(s.right) - (map?.getClientRects().length ? map.getBoundingClientRect() : w).right }; })()`);
    check(Math.abs(line2.from) <= 1.5 && Math.abs(line2.to) <= 1.5, `${tag}: …as wide as what stands in the tab, no further`, line2);
    const a2 = await area(p, ".topbar .ws-pill:not(.active)");
    check(!!a2 && a2.own && a2.h >= 43.5, `${tag}: the other tab takes a 44 px tap too`, a2);
    await ws(p,`for (const [i,name] of ['Planning notes','Research notes','Design review'].entries()) { m.switchWorkspace(i+1); if (m.isUnusedPane(m.workspace.focused())) m.setDraft(m.workspace.focused(), name); m.setMosaicName(i+1,name); } m.switchWorkspace(0)`);
    await sleep(300);
    if (d.w < 1100) {
      const dots = await rect(p, '.topbar > .ws-dots'), all = await rect(p, '.topbar .tb-mosaics'), bell = await rect(p, '.topbar .notification-bell');
      /** The tabs that can be seen, and whether each is whole: no fragment of another name, no name cut short. */
      const tabs = () => p.eval(`(() => {
        const strip = document.querySelector('.mosaic-tabs'), r = strip.getBoundingClientRect();
        const seen = [...strip.children].filter(b => b.getClientRects().length).map(b => ({ name: b.querySelector('.ws-title').textContent, own: b.getBoundingClientRect(), on: b.classList.contains('active'), waits: !!b.querySelector('.sq-approval'), cut: b.querySelector('.ws-title').scrollWidth > b.querySelector('.ws-title').clientWidth }));
        return { all: strip.children.length, names: seen.map(b => b.name), on: seen.find(b => b.on)?.name, waits: seen.filter(b => b.waits).map(b => b.name), whole: strip.scrollWidth <= strip.clientWidth && seen.every(b => !b.cut && b.own.left >= r.left - 1 && b.own.right <= r.right + 1 && b.own.width >= 44),
          free: document.querySelector('.tb-toasts').getBoundingClientRect().width };
      })()`);
      let t = await tabs();
      check(t.all === 4 && t.whole && t.names.length >= 2 && t.on === t.names[0], `${tag}: of four named mosaics the bar has whole tabs only, as many as fit`, t);
      await ws(p, `m.switchWorkspace(3)`);
      await sleep(400);
      t = await tabs();
      check(t.whole && t.names.length >= 2 && t.on === 'Design review' && t.names.at(-1) === 'Design review', `${tag}: …the open one is always among them, in its place`, t);
      // The last one's chat waits for the person while another mosaic is open.
      const c = await wsClient('asks'), asks = await ws(p, `return m.workspace.orderOf(1).map(id => m.workspace.panes[id].content.sessionId).find(Boolean)`);
      await ws(p, `m.openSession('ses_2b7e91c04d5a'); m.switchWorkspace(0)`);
      await c.rpc('send', { session_id: 'ses_2b7e91c04d5a', content: [{ type: 'text', text: 'delete the build cache please' }], delivery: 'auto' });
      await p.waitFor(`document.querySelector('.mosaic-tabs [data-ws="3"] .sq-approval')`, 15000).catch(() => {});
      await sleep(400);
      t = await tabs();
      check(t.whole && t.on === t.names[0] && t.waits.join() === 'Design review', `${tag}: …and so is one that waits for the person`, { t, asks });
      await p.shot(`${SHOTS}/topbar-${tag.replace(/ /g, "-")}-waits.png`, { x: 0, y: 0, width: d.w, height: 120 });
      await c.rpc('abort', { session_id: 'ses_2b7e91c04d5a' });
      c.close();
      await p.waitFor(`!document.querySelector('.mosaic-tabs .sq-approval')`, 8000).catch(() => {});
      check(!!dots && dots.l >= all.r + 7 && dots.r <= bell.l - 7, `${tag}: even the picker's and bell's invisible targets stay clear of the marks`, {dots, all, bell});
      await p.eval(`__mod('lib/ui.ts').then(m=>m.toast({level:'info',message:'Saved'}))`);
      check(await p.eval(`getComputedStyle(document.querySelector('.topbar > .ws-dots')).visibility === 'hidden' && !!document.querySelector('.toasts.in-bar .newest')`), `${tag}: a toast takes the middle without drawing over the marks`);
      await p.eval(`__mod('lib/ui.ts').then(m=>m.toasts().forEach(t=>m.dismissToast(t.id)))`);
      check(await p.eval(`getComputedStyle(document.querySelector('.topbar > .ws-dots')).visibility === 'visible'`), `${tag}: the marks return when the toast leaves`);
    }
    await unread(0);
    check(!await rect(p,'.topbar .notification-badge'), `${tag}: no badge for zero unread`);
    const picker = await p.box('.tb-mosaics');
    await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:picker.cx,y:picker.cy}]});
    await sleep(800);
    check(await p.eval(`document.querySelector('.toasts .newest')?.textContent.includes('All mosaics')`), `${tag}: holding the picker shows its name`);
    await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await sleep(100);
    check(!await rect(p,'.mosaics-page'), `${tag}: releasing the tip doesn't open the picker`);
    if (await rect(p,'.mosaics-page')) await p.key('Escape');
    const num = await ws(p,`return m.workspace.order().length`), more = await p.box('.tb-new-more');
    await p.tap(more.cx,more.cy);
    check(await p.eval(`['Chat','Web view','Note'].every(s=>[...document.querySelectorAll('.new-menu .menu-label')].some(l=>l.textContent===s))`) && await ws(p,`return m.workspace.order().length`) === num, `${tag}: the chevron opens the existing New menu without creating a tile`);
    await p.key('Escape');
    const main = await p.box('.tb-new-main'), inNew = () => ws(p,`const c = m.workspace.panes[m.workspace.focused()].content; return c.type === 'chat' && !c.sessionId`), before = await inNew();
    await p.tap(main.cx,main.cy);
    check(!before && await inNew(), `${tag}: a tap on the pencil starts a chat`);
    check(!p.errors.length, `${tag}: no page errors`, p.errors.slice(0, 3));
    await p.close();
  }

  // ── a chat on another page needs the person or stopped: its mark has the colour of the sign on the tab, and the tab leads there ──
  for (const d of [{ name: "Fold", w: 693, h: 769, touch: true }, { name: "phone", w: 412, h: 915, touch: true }, { name: "desktop", w: 1440, h: 900 }]) {
    await mock("/__mock/reset");
    await mock("/__mock/mosaics/reset");
    const p = await device();
    await p.viewport(d.w, d.h, !!d.touch, d.touch ? 2.625 : 1);
    await signIn(p, `Signs ${d.name}`);
    const chats = ["ses_8c1f2a9d4e70", "ses_7a1c5e93b2d0", "ses_f01d7e2a9b31", "ses_2b7e91c04d5a", "ses_1d9e4b7a0c52", "ses_5a3e8f10c2d9"];
    await ws(p, `m.openSession('${chats[0]}', { pane: m.workspace.focused() })`);
    for (const id of chats.slice(1)) await ws(p, `m.openSession('${id}', { beside: true })`);
    const tiles = await ws(p, `return ${JSON.stringify(chats)}.map((id) => m.paneShowing(id))`);
    const says = (of) => p.eval(`__mod('lib/store.ts').then((m) => { for (const [id, of] of Object.entries(${JSON.stringify(of)})) m.upsertSession({ ...m.state.sessions[id].info, status: 'idle', now: undefined, ...of }); })`);
    const needs = (minutes) => ({ status: "awaiting_approval", now: { needs: [{ kind: "approval", what: "Delete 2 folders?", since: Date.now() - minutes * 60_000 }] } });
    const seen = async () => (await ws(p, `return m.shownPanes().split(' ')`)).map((id) => tiles.indexOf(id));
    const press = async (i) => {
      // (A phone has the mosaics in its drawer.)
      if (d.name === "phone") await p.eval(`__mod('lib/ui.ts').then((m) => m.setDrawerOpen(true))`), await sleep(400);
      const b = await p.box(`${d.name === "phone" ? ".drawer-layer.open" : ".topbar"} [data-ws="${i}"]`);
      if (d.touch) await p.tap(b.cx, b.cy);
      else await p.mouse(b.cx, b.cy);
      await sleep(600);
    };
    // (A drawer shows the mosaics once there are two.)
    if (d.touch) await ws(p, `m.switchWorkspace(1); m.openSession('ses_4b7d2e9a0c15'); m.switchWorkspace(0)`);
    // (On a desktop all are on the screen, but for one over all the others.)
    const first = () => ws(p, `m.focusPane('${tiles[0]}'); ${d.touch ? "" : `if (!m.workspace.maximized()) m.toggleMaximize('${tiles[0]}')`}`);
    await says(Object.fromEntries(chats.map((id) => [id, {}])));
    await first();
    await sleep(500);
    await press(0);
    check((await seen())[0] === 0, `${d.name}: nothing to say, the tab one is in stays where it is`, await seen());
    await says({ [chats[3]]: needs(9), [chats[5]]: needs(2) });
    await sleep(300);
    if (d.touch) {
      const colour = (sel) => p.eval(`(() => { const e = [...document.querySelectorAll('.ws-dots button')]${sel}; return getComputedStyle(e).backgroundColor; })()`);
      const warn = await p.eval(`(() => { const e = document.createElement('i'); e.style.color = 'var(--warn)'; document.body.append(e); const c = getComputedStyle(e).color; e.remove(); return c; })()`);
      check((await colour("[3]")) === warn && (await colour("[5]")) === warn && (await colour("[4]")) !== warn, `${d.name}: the marks of the two that wait stand out`, [await colour("[3]"), await colour("[4]"), warn]);
      await p.shot(`${SHOTS}/topbar-signs-${d.name}.png`);
    }
    await press(0);
    check((await seen()).includes(3), `${d.name}: the tab leads to the one that waits longest`, await seen());
    await press(0);
    check((await seen()).includes(5), `${d.name}: …pressed again, to the next`, await seen());
    if (d.touch) {
      await first();
      await ws(p, `m.switchWorkspace(1)`);
      await sleep(400);
      await press(0);
      check((await seen()).includes(3), `${d.name}: from another mosaic it opens where the longest waits`, await seen());
    }
    check(!p.errors.length, `${d.name}: no page errors`, p.errors.slice(0, 3));
    await p.close();
  }

  // ── phones, also a folded one: no top bar; the header's New is a 44 px target ──
  for (const [w, h] of [
    [412, 915],
    [344, 882],
  ]) {
    await mock("/__mock/reset");
    const p = await device();
    await p.viewport(w, h, true, 2.625);
    await signIn(p, `Phone ${w}`);
    await sleep(600);
    check(!(await rect(p, ".topbar")), `${w} px: no top bar on a phone`);
    const a = await area(p, ".pane.focused .head-new");
    check(!!a && a.own && a.w >= 43.5 && a.h >= 43.5, `${w} px: the header's New takes a 44 px tap`, a);
    const head = await rect(p, ".pane.focused .pane-head");
    check(!!head && head.h <= 52, `${w} px: the tile header stays one slim line (${head?.h} px)`, head);
    check(!p.errors.length, `${w} px: no page errors`, p.errors.slice(0, 3));
    await p.close();
  }

  // ── a desktop keeps its bar ──
  await mock("/__mock/reset");
  const desk = await device();
  await desk.viewport(1440, 900);
  await signIn(desk, "Desktop");
  await unread(72);
  const dbar = await rect(desk, ".topbar");
  const dnew = await rect(desk, ".topbar .tb-new");
  check(dbar?.h === 42 && dnew?.h === 32, "desktop: the 42 px bar as before, New as high as every button with a mouse (32 px)", { dbar, dnew });
  const dtab = await style(desk, ".topbar .ws-pill.active");
  check(dtab.shadow !== "none", "desktop: the mosaic tab keeps its tab shape", dtab);
  check((await desk.eval(`document.querySelector('.topbar .notification-badge')?.textContent`)) === "9+", "desktop: 72 unread shows 9+ there too");
  check(!desk.errors.length, "desktop: no page errors", desk.errors.slice(0, 3));
  await desk.close();
  finish();
});
