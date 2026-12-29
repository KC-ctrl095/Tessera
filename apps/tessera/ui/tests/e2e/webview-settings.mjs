// Settings → Web & voice → More about web views: how sharp pictures are while pages move
// (Auto / Sharp / Smooth), saved on the server, the plain note on a server
// that draws pages slowly, and on one with little memory (its own browser off
// until turned on). Desktop and phone, light and dark.
import { SHOTS, check, device, finish, run, signIn, sleep, wsClient } from "./cdp.mjs";

run(async () => {
  const ws = await wsClient("webview settings script");
  const info = async () => (await ws.rpc("get_browser")).result;
  /** What unfolds under the browser's card (its finer choices live there). */
  const more = `[...document.querySelectorAll('.disclosure')].find(d => d.textContent.trim() === 'More about web views')`;
  const center = (p, sel) => p.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); const b = e.closest('.settings-body'); b.dispatchEvent(new WheelEvent('wheel')); b.scrollTop += e.getBoundingClientRect().top - b.getBoundingClientRect().top - b.clientHeight / 3; })()`);
  const open = async (p) => {
    await p.eval(`__mod('lib/ui.ts').then(u => { u.setDrawerOpen?.(false); u.openSettings('search'); })`);
    await p.waitFor(`!!(${more})`, 8000);
    await p.eval(`(() => { const d = ${more}; if (d.getAttribute('aria-expanded') !== 'true') d.click(); })()`);
    await p.waitFor(`[...document.querySelectorAll('.setting-title')].some(t => t.textContent === 'Picture while pages move')`, 8000);
    await center(p, '#browser-picture');
    await sleep(300);
  };
  /** Settings closed: opened again it asks the server anew. (A page one has typed into stays as it is until then.) */
  const anew = async (p) => {
    await p.eval(`__mod('lib/ui.ts').then(u => u.setSettingsTab(null))`);
    await p.waitFor(`!document.querySelector('#server-web-browser')`, 8000);
  };
  const row = `[...document.querySelectorAll('.setting-row')].find(r => r.querySelector('.setting-title')?.textContent === 'Picture while pages move')`;
  const state = (p) =>
    p.eval(`(() => { const r = ${row}; if (!r) return null; const b = [...r.querySelectorAll('.segmented button')]; return { options: b.map(x => x.textContent.trim()), on: b.find(x => x.getAttribute('aria-checked') === 'true')?.textContent.trim(), warn: b.filter(x => x.classList.contains('warn')).map(x => x.textContent.trim()), help: r.querySelector('.setting-help')?.textContent ?? '', slow: !!r.querySelector('.webview-slow') }; })()`);
  const hit = async (p, expression, touch) => {
    const point = `(() => { const b = ${expression}; if (!b) return null; const r = b.getBoundingClientRect(); const x = r.x + r.width / 2, y = r.y + r.height / 2; return b.contains(document.elementFromPoint(x, y)) ? [x,y] : null; })()`;
    await p.waitFor(point);
    const at = await p.eval(point);
    if (touch) await p.tap(...at); else await p.mouse(...at);
    await sleep(500);
  };
  const choose = async (p, label, touch = false) => {
    await center(p, '#browser-picture');
    await hit(p, `[...document.querySelectorAll('#browser-picture .segmented button')].find(x => x.textContent.trim() === ${JSON.stringify(label)})`, touch);
  };

  // A fast server: Auto, no note.
  const p = await device();
  await p.viewport(1440, 900);
  await signIn(p, "Web view settings desktop");
  await open(p);
  let s = await state(p);
  check(JSON.stringify(s?.options) === JSON.stringify(["Auto", "Sharp", "Smooth"]), "three choices: Auto, Sharp, Smooth", s);
  check(s?.on === "Auto" && /^As sharp as this server can draw smoothly\.$/.test(s.help), "Auto is the default, explained in a line", s);
  check(!s?.slow && s?.warn.length === 0, "no note on a fast server", s);
  await p.shot(`${SHOTS}/webview-quality-desk-fast.png`);

  // Exact-origin private-site settings are visible and round-trip.
  check(await p.eval(`!!document.querySelector('textarea[aria-label="Allowed private sites"]')`), 'private-site allow list is available in settings');
  await p.eval(`(() => {
    const t = document.querySelector('textarea[aria-label="Allowed private sites"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(t, 'http://localhost:18272\\nhttp://192.168.0.1');
    t.dispatchEvent(new Event('input', { bubbles: true }));
    [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Save sites').click();
  })()`);
  await p.waitFor(`document.querySelector('.dialog-actions button[type=submit]')`);
  await p.click('.dialog-actions button[type=submit]');
  await sleep(500);
  check(JSON.stringify((await info()).private_sites) === JSON.stringify(['http://localhost:18272', 'http://192.168.0.1']), 'private sites save as exact origins without paths');

  for (const width of [344, 768, 1440]) {
    await p.viewport(width, 900);
    for (const theme of ['light', 'dark']) {
      await p.theme(theme);
      await p.eval(`document.querySelector('textarea[aria-label="Allowed private sites"]').scrollIntoView({block:'center'})`);
      await sleep(200);
      check(await p.eval(`document.documentElement.scrollWidth <= innerWidth + 1`), `private sites fit ${width}px ${theme}`);
      await p.shot(`${SHOTS}/webview-private-sites-${width}-${theme}.png`);
    }
  }

  // Smooth is saved on the server and explained.
  await open(p);
  await choose(p, "Smooth");
  s = await state(p);
  check(s?.on === "Smooth" && /sharp once it stops/.test(s.help), "Smooth: chosen, with what it means", s);
  check((await info()).quality === "smooth", "saved on the server");
  await choose(p, "Auto");
  check((await info()).quality === "auto", "back to Auto");

  // A slow server: a plain note.
  await ws.rpc("mock_browser_speed", { speed: 14.8 });
  await anew(p);
  await open(p);
  s = await state(p);
  check(s?.slow && /draws web pages slowly \(about 15 sharp frames a second\)/.test(s.help) && /Auto keeps them smooth/.test(s.help), "a slow server gets a plain note", s?.help);
  for (const theme of ["light", "dark"]) {
    await p.theme(theme);
    await sleep(250);
    const box = await p.eval(`(() => { const r = (${row}).closest('.card').getBoundingClientRect(); return { x: r.x - 8, y: r.y - 8, width: r.width + 16, height: r.height + 16 }; })()`);
    await p.shot(`${SHOTS}/webview-quality-desk-slow-${theme}.png`, box);
  }

  // A server with little memory: its own browser is off by default, said
  // plainly, and one switch turns it on.
  const low = (pg) =>
    pg.eval(`(() => { const r = document.querySelector('#server-web-browser'); const n = r?.querySelector('.setting-help'); const t = r?.querySelector('[role=switch]'); const b = t?.getBoundingClientRect(); return n ? { text: n.textContent, on: t?.getAttribute('aria-checked'), quality: !!(${row}) || !!(${more}), at: b && [b.x + b.width / 2, b.y + b.height / 2], fits: document.documentElement.scrollWidth <= innerWidth + 1 && r.getBoundingClientRect().right <= innerWidth + 1 } : null; })()`);
  const openLow = async (pg) => {
    await anew(pg);
    await pg.eval(`__mod('lib/ui.ts').then(u => { u.setDrawerOpen?.(false); u.openSettings('search'); })`);
    await pg.waitFor(`/This server has/.test(document.querySelector('#server-web-browser .setting-help')?.textContent)`, 8000);
    await center(pg, '#server-web-browser');
    await sleep(300);
  };
  await ws.rpc("mock_browser_memory", { ram: 1073741824 });
  await openLow(p);
  let l = await low(p);
  check(/This server has 1\.0 GB of memory/.test(l?.text) && /on your computers that run Tessera/.test(l?.text), "a small server says plainly why its web views are off", l?.text);
  check(l?.on === "false" && l.quality === false, "off, and the browser's other settings wait until it is on", l);
  for (const theme of ["light", "dark"]) {
    await p.theme(theme);
    await sleep(250);
    await p.shot(`${SHOTS}/webview-low-memory-desk-${theme}.png`);
  }
  await center(p, '#server-web-browser');
  await hit(p, `document.querySelector('#server-web-browser [role=switch]')`, false);
  check((await info()).enabled !== false, "one switch turns web views on for this server");
  l = await low(p);
  check(l?.on === "true" && l.quality === true, "on: the switch shows it and the browser's settings are back", l);
  await center(p, '#server-web-browser');
  await hit(p, `document.querySelector('#server-web-browser [role=switch]')`, false);
  check((await info()).enabled === false, "and off again");
  await p.close();

  // The note on a folded phone.
  const c = await device();
  await c.viewport(344, 882, true, 2.625);
  await signIn(c, "Web view settings cover");
  for (const theme of ["dark", "light"]) {
    await c.theme(theme);
    await openLow(c);
    l = await low(c);
    check(l?.fits === true && /1\.0 GB/.test(l.text), `cover screen ${theme}: the note and its switch fit`, l);
    await c.shot(`${SHOTS}/webview-low-memory-cover-${theme}.png`);
  }
  await c.close();
  await ws.rpc("mock_browser_memory", { ram: null });

  // A phone: the row fits, and works by touch.
  await ws.rpc("set_browser", { enabled: true });
  const m = await device();
  await m.viewport(412, 915, true, 2.625);
  await signIn(m, "Web view settings phone");
  for (const theme of ["dark", "light"]) {
    await m.theme(theme);
    await open(m);
    const fits = await m.eval(`(() => { const r = ${row}; const seg = r.querySelector('.segmented').getBoundingClientRect(); return seg.right <= innerWidth + 1 && seg.left >= -1 && document.documentElement.scrollWidth <= innerWidth + 1; })()`);
    check(fits === true, `phone ${theme}: the choices fit the screen`, fits);
    await m.shot(`${SHOTS}/webview-quality-phone-${theme}.png`);
  }
  await choose(m, "Sharp", true);
  check((await info()).quality === "sharp", "a tap on the phone chooses Sharp");
  await choose(m, "Auto", true);
  await m.close();
  ws.close?.();
  finish();
});
