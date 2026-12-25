// Visible mosaic tabs (like browser tabs) and Bots → New bot. (Following the
// live end of a chat has its own suites: follow, follow-resize, follow-layout.)
// Synthetic data only. Fine/coarse desktop, folded and unfolded phone; both themes.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => { ${js} })`);
const visible = (p, sel) => p.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= innerWidth + 1; })()`);
const hit = async (p, sel, touch) => { const b = await p.box(sel); if (b) await (touch ? p.tap(b.cx, b.cy) : p.mouse(b.cx, b.cy)); return !!b; };
const hittable = (p, sel) => p.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return false; const r = e.getBoundingClientRect(); return e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); })()`);
const drawer = async (p) => {
  await p.eval(`__mod('lib/ui.ts').then(u => u.setDrawerOpen(true))`);
  await p.waitFor(`document.querySelector('.drawer-layer.open') && new DOMMatrixReadOnly(getComputedStyle(document.querySelector('.drawer-panel')).transform).m41 === 0`);
};

run(async () => {
  for (const [label, width, height, touch] of [
    ['desktop-fine', 1440, 900, false], ['desktop-coarse', 1440, 900, true],
    ['folded', 344, 882, true], ['fold', 884, 1104, true],
  ]) {
    if (process.env.ONLY && !label.includes(process.env.ONLY)) continue;
    await mock('/__mock/reset');
    await mock('/__mock/mosaics/reset');
    const c = await wsClient(`Desktop UI ${label}`);
    const p = await device();
    await p.viewport(width, height, width < 1100, touch ? 2 : 1);
    // Coarse touchscreen desktop keeps a desktop UA and non-mobile viewport.
    if (touch) await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await signIn(p, label);
    const detection = await ws(p, `return { mode: m.workspace.mode(), width: innerWidth, coarse: matchMedia('(pointer: coarse)').matches, fine: matchMedia('(pointer: fine)').matches }`);
    console.log('DETECTION', label, JSON.stringify(detection));
    check(detection.coarse === touch && detection.mode === (width >= 1100 ? 'tile' : width >= 640 ? 'dual' : 'mobile'), `${label}: width controls layout, pointer controls touch targets`, detection);
    const all = '.topbar [aria-label="All mosaics"]';
    if (width >= 640 && touch) {
      check(!(await visible(p, '.topbar .ws-pill')) && !(await visible(p, all)), `${label}: one chat alone has no mosaic to speak of: no tab, no picker`);
      const two = [];
      for (const title of ['First plan', 'Second plan']) two.push((await c.rpc('create_session', { title })).result.id);
      await ws(p, `m.openSession(${JSON.stringify(two[0])}, { pane: m.workspace.focused() }); m.openSession(${JSON.stringify(two[1])}, { beside: true })`);
      await p.waitFor(`document.querySelector('.topbar .ws-pill')`);
      check(await visible(p, '.topbar .ws-pill') && await visible(p, all) && await hittable(p, all), `${label}: both come with the second tile`);
    } else if (width >= 640) {
      check(await visible(p, '.topbar .ws-pill'), `${label}: the first mosaic tab is visible even with only one mosaic`);
      check(await visible(p, all) && await hittable(p, all), `${label}: All mosaics is obvious before making a second mosaic`);
    }
    const named = [];
    if (width >= 640 && await hit(p, '.topbar [aria-label="All mosaics"]', touch)) {
      await p.waitFor(`document.querySelector('.mosaics-page .mz-card[role="option"]')`);
      await p.shot(`${SHOTS}/desktop-ui-${label}-picker.png`);
      check(await p.eval(`document.querySelectorAll('.mosaics-page .mz-card[role="option"]').length === 1`), `${label}: All mosaics opens the existing picker with the first mosaic`);
      await hit(p, '.mosaics-page .overview-head .btn', touch);
      await p.waitFor(`document.querySelectorAll('.topbar .ws-pill').length === 2`);
      check((await ws(p, `return m.workspace.active()`)) === 1, `${label}: the picker's Mosaic button creates and opens another mosaic`);
      for (const [i, name] of ['Planning', 'Research', 'Build'].entries()) {
        const info = (await c.rpc('create_session', { title: `${name} content` })).result;
        const marker = `Unique ${name} mosaic content`;
        await c.rpc('send', { session_id: info.id, content: [{ type: 'text', text: marker }], attachments: [] });
        await c.rpc('abort', { session_id: info.id });
        named.push({ i, name, id: info.id, marker });
      }
      await ws(p, `const items = ${JSON.stringify(named)}; for (const n of items) { if (n.i === 2) m.newWorkspace(); m.switchWorkspace(n.i); m.openSession(n.id, { pane: m.workspace.focused() }); m.setMosaicName(n.i, n.name); } for (let i = 3; i < 9; i++) { m.newWorkspace(); m.setDraft(m.workspace.focused(), 'Begun ' + i); m.setMosaicName(i, 'Synthetic workspace ' + (i + 1)); }`);
      await sleep(300);
      check(await p.eval(`['Planning', 'Research', 'Build'].every((name, i) => document.querySelector('.topbar .ws-pill[data-ws="' + i + '"]')?.textContent.includes(name))`), `${label}: three tabs show their distinct mosaic names`);
      check(await visible(p, '.topbar [aria-label="All mosaics"]') && await visible(p, '.topbar .tb-new'), `${label}: nine mosaic tabs never push All mosaics or New offscreen`);
      // A mosaic's little map sits inside its tab.
      await ws(p, `m.splitPane('right')`);
      await sleep(300);
      const dots = await p.eval(`[...document.querySelectorAll('.topbar .ws-pill .ws-map')].filter((d) => d.getClientRects().length).map((d) => { const a = d.closest('.ws-pill').getBoundingClientRect(), b = d.getBoundingClientRect();
        return b.top >= a.top && b.bottom <= a.bottom && b.left >= a.left && b.right <= a.right; })`);
      check(dots.length > 0 && dots.every(Boolean), `${label}: a mosaic's little map stays inside its tab`, dots);
    }
    if (label === 'desktop-fine') {
      // Showing and hiding the sidebar animates, only on a toggle (never at start).
      check(await p.eval(`!document.querySelector('.shell').dataset.sbAnim`), `${label}: no sidebar animation at start`);
      const hide = await p.eval(`(() => { document.querySelector('.shell > .sidebar button[aria-label="Hide sidebar"]').click(); return new Promise((r) => requestAnimationFrame(() => { const e = document.querySelector('.shell > .rail');
        r({ anim: document.querySelector('.shell').dataset.sbAnim, name: e && getComputedStyle(e).animationName, width: e && e.getBoundingClientRect().width }); })); })()`);
      check(hide.anim === 'close' && hide.name === 'fade-in' && hide.width < 80, `${label}: hiding the sidebar fades the rail in at its own width (nothing animates a width)`, hide);
      await sleep(600);
      const show = await p.eval(`(() => { document.querySelector('.shell > .rail .rail-logo').click(); return new Promise((r) => requestAnimationFrame(() => { const e = document.querySelector('.shell > .sidebar');
        r({ anim: document.querySelector('.shell').dataset.sbAnim, name: e && getComputedStyle(e).animationName, width: e && e.getBoundingClientRect().width }); })); })()`);
      check(show.anim === 'open' && show.name === 'sb-panel-in' && show.width > 240, `${label}: showing the sidebar slides the panel in at its full width`, show);
      await sleep(600);
      const after = await p.eval(`({ anim: document.querySelector('.shell').dataset.sbAnim || '', width: document.querySelector('.shell > .sidebar').getBoundingClientRect().width })`);
      check(!after.anim && after.width > 240, `${label}: the sidebar settles at its full width`, after);
      // Tooltips read clearly: their text has at least 4.5:1 on their own background.
      const tipAt = await p.box('.shell > .sidebar button[aria-label="Hide sidebar"]');
      await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: tipAt.cx, y: tipAt.cy });
      await p.waitFor(`document.querySelector('.tooltip')`, 4000).catch(() => {});
      const tip = await p.eval(`(() => { const t = document.querySelector('.tooltip'); if (!t) return null; const cs = getComputedStyle(t);
        const rgb = (c) => c.match(/[\\d.]+/g).slice(0, 3).map(Number), lin = (v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
        const lum = (c) => { const [r, g, b] = rgb(c).map(lin); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
        const a = lum(cs.color), b = lum(cs.backgroundColor);
        return { color: cs.color, bg: cs.backgroundColor, ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) }; })()`);
      check(tip && tip.ratio >= 4.5, `${label}: tooltips are readable`, tip);
    }
    if (width < 640) {
      // A phone keeps no mosaic without a chat in it.
      const chats = [];
      for (let i = 1; i < 9; i++) chats.push((await c.rpc('create_session', { title: `Synthetic plan ${i}` })).result.id);
      await ws(p, `${JSON.stringify(chats)}.forEach((id, i) => { m.switchWorkspace(i + 1); m.openSession(id, { pane: m.workspace.focused() }); }); m.switchWorkspace(0);`);
    }
    for (const theme of ['light', 'dark']) {
      await p.eval(`__mod('lib/ui.ts').then(u => u.toasts().forEach(t => u.dismissToast(t.id)))`);
      await p.theme(theme);
      await sleep(200);
      for (const n of named) {
        const sel = `.topbar .ws-pill[data-ws="${n.i}"]`;
        await p.eval(`document.querySelector(${JSON.stringify(sel)}).scrollIntoView({ inline: 'nearest', block: 'nearest' })`);
        await sleep(150);
        await hit(p, sel, touch);
        await p.waitFor(`document.querySelector('.pane.focused .transcript')?.textContent.includes(${JSON.stringify(n.marker)})`, 8000);
        check((await ws(p, `return m.workspace.active()`)) === n.i && await p.eval(`document.querySelector('.pane.focused .transcript').textContent.includes(${JSON.stringify(n.marker)})`), `${label} ${theme}: clicking ${n.name} shows its own chat content`);
      }
      await p.shot(`${SHOTS}/desktop-ui-${label}-${theme}.png`);
      if (width < 1100) {
        await drawer(p);
        check(await visible(p, '.drawer-layer.open .sb-ws-all') && await hittable(p, '.drawer-layer.open .sb-ws-all'), `${label} ${theme}: the drawer's All mosaics stays reachable with nine mosaics`);
        const side = '.drawer-layer.open';
        await hit(p, `${side} .sb-tab[id$="-bots"]`, touch);
        await sleep(200);
        const add = `${side} [aria-label="New bot"]`;
        check(await visible(p, add), `${label} ${theme}: Bots has a simple New bot button`);
        if (touch) { const g = await p.box(add); check(g.w >= 44 && g.h >= 44, `${label} ${theme}: New bot has a real 44px touch target`, g); }
        await p.shot(`${SHOTS}/desktop-ui-${label}-bots-${theme}.png`);
        if (await hit(p, add, touch)) {
          await p.waitFor(`document.querySelector('.bot-editor #be-name')`);
          check(await p.eval(`__mod('lib/ui.ts').then(u => { const r = document.querySelector('.bot-editor').getBoundingClientRect(); return u.botEditor()?.id === null && u.drawerOpen() && !!document.elementFromPoint(r.x + r.width / 2, r.y + 80)?.closest('.bot-editor'); })`), `${label} ${theme}: New bot opens the existing new editor, over the list it was opened from`);
          await p.shot(`${SHOTS}/desktop-ui-${label}-editor-${theme}.png`);
          if (label === 'folded' && theme === 'light') {
            // Existing form validation, server refusal, and secure defaults remain on this path.
            await p.clickText('.be-actions button', 'Create and edit');
            check(await p.eval(`/Give your bot a name/.test(document.querySelector('.bot-editor').textContent)`), 'new bot still requires a name');
            await p.eval(`(() => { const e = document.querySelector('.bot-editor input.input:not(.mono)'); Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value').set.call(e, 'UI test bot'); e.dispatchEvent(new Event('input', { bubbles: true })); })()`);
            await p.eval(`__mod('lib/store.ts').then(m => { window.__saveBot = m.api.saveBot; m.api.saveBot = async () => { throw new Error('This device is not allowed to manage bots.'); }; })`);
            const count = (await c.rpc('list_bots')).result.length;
            await p.clickText('.be-actions button', 'Create and edit');
            check(await p.eval(`/not allowed to manage bots/.test(document.querySelector('.bot-editor').textContent)`) && (await c.rpc('list_bots')).result.length === count, 'existing editor shows a refused save and creates nothing');
            await p.eval(`__mod('lib/store.ts').then(m => { m.api.saveBot = window.__saveBot; delete window.__saveBot; })`);
            await p.clickText('.be-actions button', 'Create and edit');
            await p.waitFor(`/(^|\\s)Save$/.test(document.querySelector('.be-actions')?.innerText.trim() ?? '')`);
            const made = (await c.rpc('list_bots')).result.find(b => b.name === 'UI test bot');
            check(made?.permission === 'default' && made.tools === 'assistant' && made.machines?.default === 'no_access' && made.secrets?.default === false, 'new button uses the existing safe permissions/tools/no-machine-access defaults', made && { permission: made.permission, tools: made.tools, machines: made.machines, secrets: made.secrets });
            await c.rpc('delete_bot', { id: made.id });
          }
          await p.eval(`__mod('lib/ui.ts').then(u => u.setBotEditor(null))`);
          await p.waitFor(`!document.querySelector('.bot-editor')`);
          check(await visible(p, add) && await hittable(p, add), `${label} ${theme}: …which is there again when it closes`);
        }
        await p.eval(`__mod('lib/ui.ts').then(u => u.setDrawerOpen(false))`);
        if (label === 'folded' || label === 'fold') {
          // The server is genuinely empty, not just the client store.
          for (const b of (await c.rpc('list_bots')).result) await c.rpc('delete_bot', { id: b.id });
          await drawer(p);
          await hit(p, '.drawer-layer.open .sb-tab[id$="-bots"]', touch);
          await p.waitFor(`document.querySelector('.drawer-layer.open .sb-none')?.textContent.includes('A bot is a helper')`, 8000);
          const add = '.drawer-layer.open [aria-label="New bot"]';
          check((await c.rpc('list_bots')).result.length === 0 && await visible(p, add), `${label} ${theme}: a genuinely empty Bots list offers New bot`);
          const g = await p.box(add); check(g.w >= 44 && g.h >= 44, `${label} ${theme}: empty-state New bot has a real 44px touch target`, g);
          await p.shot(`${SHOTS}/desktop-ui-${label}-no-bots-${theme}.png`);
          await hit(p, add, touch);
          await p.waitFor(`document.querySelector('.bot-editor #be-name')`, 8000);
          const name = `First ${label} ${theme} bot`;
          await p.eval(`(() => { const e = document.querySelector('.bot-editor input.input:not(.mono)'); Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value').set.call(e, ${JSON.stringify(name)}); e.dispatchEvent(new Event('input', { bubbles: true })); })()`);
          await p.clickText('.be-actions button', 'Create and edit');
          await p.waitFor(`/(^|\\s)Save$/.test(document.querySelector('.be-actions')?.innerText.trim() ?? '')`, 8000);
          const made = (await c.rpc('list_bots')).result;
          check(made.length === 1 && made[0].name === name && made[0].permission === 'default' && made[0].tools === 'assistant', `${label} ${theme}: empty state → New bot → editor → create reaches the server with safe defaults`, made.map(b => ({ name: b.name, permission: b.permission, tools: b.tools })));
          await p.shot(`${SHOTS}/desktop-ui-${label}-first-bot-${theme}.png`);
          await p.eval(`__mod('lib/ui.ts').then(u => { u.setBotEditor(null); u.setDrawerOpen(false); })`);
        }
      }
    }
    check(!p.errors.length, `${label}: no page errors`, p.errors);
    await p.close();
    c.close();
  }
  finish();
});
