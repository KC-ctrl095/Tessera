// The top bar on touch screens (an unfolded Fold, a tablet): slim, its controls in proportion (New is
// no bigger than the others), every control a finger's 44 px through an invisible area, a quiet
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
    return { w: reach(-1, 0) + reach(1, 0), h: reach(0, -1) + reach(0, 1), own: true, vw: r.width, vh: r.height };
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
    for (const id of ["ses_7d3a91e5c4b2", "ses_7a1c5e93b2d0", "ses_f01d7e2a9b31"]) await ws(p, `const f = m.workspace.focused(); m.openSession('${id}', { newPane: true }); m.focusPane(f)`);
    await ws(p, `m.focusPane(m.workspace.order()[0])`);
    await sleep(1200);
    const tag = d.name;

    // ── slim, in proportion ──
    const bar = await rect(p, ".topbar");
    check(!!bar && bar.h >= 40 && bar.h <= 44, `${tag}: the top bar is slim (${bar?.h} px)`, bar);
    const icon = await rect(p, ".topbar .notification-bell");
    const fresh = await rect(p, ".topbar .tb-new");
    check(!!fresh && fresh.h <= 32 && Math.abs(fresh.h - icon.h) <= 2, `${tag}: New is as tall as the other controls (${fresh?.h} vs ${icon?.h} px)`, { fresh, icon });
    check(!!fresh && fresh.w <= (d.w >= 820 ? 140 : 72), `${tag}: …and compact (${fresh?.w} px wide)`, fresh);
    check(!!fresh && fresh.b <= bar.b && fresh.t >= bar.t, `${tag}: …inside the bar`, { fresh, bar });
    check(bar.t === 32 && bar.r <= d.w - 4 && bar.l >= 12, `${tag}: just one system inset above the bar`, bar);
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
    check((await p.eval(`document.querySelector('.topbar .notification-badge')?.textContent`)) === "3", `${tag}: 3 unread says 3`);
    await ws(p, `m.switchWorkspace(1); m.openSession('ses_1d9e4b7a0c52')`);
    await sleep(400);
    await ws(p, `m.switchWorkspace(0)`);
    await sleep(600);
    const under = await style(p, ".topbar .ws-pill.active", "::before");
    check(under.content !== "none" && under.h <= 2, `${tag}: with two mosaics, a short line marks the one you're in`, under);
    check((await style(p, ".topbar .ws-pill:not(.active)", "::before")).content === "none", `${tag}: …and only that one`);
    const a2 = await area(p, ".topbar .ws-pill:not(.active)");
    check(!!a2 && a2.own && a2.h >= 43.5, `${tag}: the other tab takes a 44 px tap too`, a2);
    await ws(p,`for (const [i,name] of ['Planning notes','Research notes','Design review'].entries()) { m.switchWorkspace(i+1); if (!m.workspace.order().length) m.newChat(); m.setMosaicName(i+1,name); } m.switchWorkspace(0)`);
    await sleep(300);
    if (d.w < 1100) {
      const dots = await rect(p, '.topbar > .ws-dots'), all = await rect(p, '.topbar .tb-mosaics'), bell = await rect(p, '.topbar .notification-bell');
      check(await p.eval(`document.querySelectorAll('.mosaic-tabs .ws-pill').length === 4 && document.querySelector('.mosaic-tabs').scrollWidth > document.querySelector('.mosaic-tabs').clientWidth`), `${tag}: four named mosaics scroll within their own strip`);
      for (const end of [false, true]) {
        const full = await p.eval(`(async () => {
          const strip = document.querySelector('.mosaic-tabs'); strip.scrollLeft = ${end ? 'strip.scrollWidth' : '0'};
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const r = strip.getBoundingClientRect();
          const tabs = [...strip.children].map(b => b.getBoundingClientRect()).filter(b => b.right > r.left + 1 && b.left < r.right - 1);
          return tabs.length === 2 && tabs.every(b => b.left >= r.left - 1 && b.right <= r.right + 1 && b.width >= 44);
        })()`);
        check(full, `${tag}: two complete tabs at the ${end ? 'end' : 'start'}, no fragment of another name`);
      }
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
    const main = await p.box('.tb-new-main');
    await p.tap(main.cx,main.cy);
    check(await ws(p,`return m.workspace.order().length`) === num + 1, `${tag}: a tap on the pencil starts a chat`);
    check(!p.errors.length, `${tag}: no page errors`, p.errors.slice(0, 3));
    await p.close();
  }

  // ── phones and the cover screen: no top bar; the header's New is a 44 px target ──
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
  check(dbar?.h === 42 && dnew?.h === 30, "desktop: the 42 px bar and 30 px New as before", { dbar, dnew });
  const dtab = await style(desk, ".topbar .ws-pill.active");
  check(dtab.shadow !== "none", "desktop: the mosaic tab keeps its tab shape", dtab);
  check((await desk.eval(`document.querySelector('.topbar .notification-badge')?.textContent`)) === "9+", "desktop: 72 unread shows 9+ there too");
  check(!desk.errors.length, "desktop: no page errors", desk.errors.slice(0, 3));
  await desk.close();
  finish();
});
