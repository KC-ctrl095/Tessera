// Settings → Help & tour. The help pages: short, linked to each other and to Settings, Back goes
// back a page. Legal: the terms of use, privacy and the open-source licences, read in
// place (built into the server like the guides); each opens, says what matters first, fits the screen
// and closes with Escape. Desktop, a folded phone (344 px) and an unfolded one; dark and light.
import { SHOTS, check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";

const ui = (p, js) => p.eval(`__mod('lib/ui.ts').then((u) => { ${js} })`);
const openHelp = async (p) => {
  await ui(p, `u.openSettings('help')`);
  await p.waitFor(`document.querySelector('.start-legal:not([open]) summary')`, 8000);
  await p.click('.start-legal summary');
  await sleep(500);
};
const legal = (p) =>
  p.eval(`(() => { const c = document.querySelector('.help-legal')?.closest('.start-legal[open]'); return c && { title: c.querySelector('summary')?.textContent, note: c.querySelector('.help-legal-note')?.textContent ?? '', links: [...c.querySelectorAll('.help-legal li')].map((l) => l.textContent.trim()) }; })()`);
/** Open one of the Legal links; what the reader shows. */
const read = async (p, name) => {
  await p.eval(`(() => { const b = [...document.querySelectorAll('.help-legal .link-btn')].find((b) => b.textContent.trim() === ${JSON.stringify(name)}); b.scrollIntoView({ block: 'center' }); b.click(); })()`);
  await p.waitFor(`document.querySelector('.guide-modal .guide-body')`, 8000).catch(() => {});
  await sleep(400);
  return p.eval(`(() => { const m = document.querySelector('.guide-modal'); if (!m) return null; const r = m.getBoundingClientRect(); const b = m.querySelector('.guide-body'); const p0 = b?.querySelector('p')?.getBoundingClientRect(); return { title: m.querySelector('.modal-head h2')?.textContent, text: b?.textContent ?? '', error: /couldn't be loaded/.test(m.textContent), tables: m.querySelectorAll('.guide-body table').length, left: r.left, right: r.right, vw: innerWidth, pageFits: document.documentElement.scrollWidth <= innerWidth + 1, inset: p0 ? Math.min(p0.left - r.left, r.right - p0.right) : 0, long: !!b && b.scrollHeight > b.clientHeight + 40, inside: !!b && b.getBoundingClientRect().bottom <= r.bottom + 1 }; })()`);
};
/** Scroll the open guide to its end: whether it moved and its last line came into view. */
const scrollsToEnd = (p) =>
  p.eval(`(async () => { const m = document.querySelector('.guide-modal'); const b = m?.querySelector('.guide-body'); if (!b) return false; b.scrollTop = b.scrollHeight; await new Promise((r) => setTimeout(r, 300)); const last = b.lastElementChild?.getBoundingClientRect(); return b.scrollTop > 0 && !!last && last.bottom <= m.getBoundingClientRect().bottom + 1; })()`);
const close = async (p) => {
  await p.key("Escape", "Escape", 0, 27);
  await sleep(400);
  return !(await p.eval(`!!document.querySelector('.guide-modal')`));
};

/** Open one of the help pages from Help & tour. */
const page = async (p, title) => {
  await p.waitFor(`[...document.querySelectorAll('.settings-body .link-btn')].some((b) => b.textContent.trim() === ${JSON.stringify(title)})`, 8000).catch(() => {});
  await p.eval(`(() => { const b = [...document.querySelectorAll('.settings-body .link-btn')].find((b) => b.textContent.trim() === ${JSON.stringify(title)}); b?.scrollIntoView({ block: 'center' }); b?.click(); })()`);
  await p.waitFor(`document.querySelector('.guide-modal .guide-body h2')`, 8000).catch(() => {});
  await sleep(400);
};
const reader = (p) =>
  p.eval(`(() => { const m = [...document.querySelectorAll('.guide-modal')]; const b = m[0]?.querySelector('.guide-body'); const r = m[0]?.getBoundingClientRect(); return { open: m.length, title: m[0]?.querySelector('.modal-head h2')?.textContent, answers: b?.querySelectorAll('h2').length ?? 0, at: b?.scrollTop ?? 0, width: r?.width ?? 0, fits: document.documentElement.scrollWidth <= innerWidth + 1 }; })()`);
const follow = async (p, href) => {
  await p.eval(`(() => { const a = document.querySelector('.guide-modal a[href="${href}"]'); a?.scrollIntoView({ block: 'center' }); })()`);
  await sleep(300);
  const at = (await reader(p)).at;
  await p.eval(`document.querySelector('.guide-modal a[href="${href}"]')?.click()`);
  await sleep(600);
  return at;
};
const back = async (p) => { await p.eval(`history.back()`); await sleep(600); };

run(async () => {
  await mock("/__mock/reset");

  // ── the help pages: short, linked to each other and to Settings ──
  for (const [name, w, h, touch] of [["desk", 1440, 900, false], ["cover", 344, 882, true]]) {
    const p = await device();
    await p.viewport(w, h, touch, touch ? 2.625 : 1);
    await signIn(p, `Help ${name}`);
    await p.theme("dark");
    await ui(p, `u.openSettings('help')`);
    await page(p, "How do I …?");
    let g = await reader(p);
    check(g.title === "How do I …?" && g.answers >= 10 && g.fits && (touch || g.width <= 721), `${name}: How do I opens as a page of short answers, in a column narrow enough to read`, g);
    await p.shot(`${SHOTS}/help-pages-${name}.png`);
    const at = await follow(p, "#page=remote-access");
    g = await reader(p);
    check(g.open === 1 && g.title === "Reaching Tessera from anywhere" && g.at < 5, `${name}: a link to another page opens it here, at its top`, g);
    if (touch) {
      await back(p);
      g = await reader(p);
      check(g.open === 1 && g.title === "How do I …?" && at > 0 && Math.abs(g.at - at) < 24, `${name}: Back returns to the page before, where it was left`, { ...g, left: at });
      await back(p);
      check((await reader(p)).open === 0 && (await p.eval(`!!document.querySelector('.settings-body')`)), `${name}: Back again closes the page, Settings stays`);
      await page(p, "How do I …?");
    } else {
      await p.key("Escape", "Escape", 0, 27);
      await sleep(400);
      await page(p, "How do I …?");
    }
    await follow(p, "#go=devices");
    await sleep(600);
    check((await reader(p)).open === 0 && (await p.eval(`!!document.querySelector('.settings-body .dev-add-btn')`)), `${name}: a Settings path in a page takes you there`);
    check(p.errors.length === 0, `${name}: help pages without errors`, p.errors);
    await p.close();
  }

  // ── a computer ──
  {
    const p = await device();
    await p.viewport(1440, 900);
    await signIn(p, "Legal");
    await p.theme("dark");
    await openHelp(p);
    const l = await legal(p);
    check(l?.title === "Legal" && JSON.stringify(l.links) === JSON.stringify(["Terms of use", "Privacy", "Open-source licences"]), "Help & tour: a Legal disclosure with the terms, privacy and licences", l);
    check(/open-source/.test(l?.note) && /no warranty/.test(l?.note) && /your responsibility/.test(l?.note), "…saying in a line: open source, no warranty, agents act for you", l?.note);
    await p.shot(`${SHOTS}/help-legal-desk.png`);

    let g = await read(p, "Terms of use");
    check(g?.title === "Terms of use" && !g.error, "Terms of use opens in place", g && { title: g.title, error: g.error });
    check(/No warranty/.test(g?.text) && /AI agents act on real systems/.test(g?.text) && /unmodified Claude Code/.test(g?.text), "…no warranty, the disclaimer for agents, Claude plans only through your own Claude Code");
    check(/Apache License/.test(g?.text) && /No affiliation/.test(g?.text), "…the licence wins, and no affiliation");
    check(g?.inset >= 12 && g?.inside, "…its text sits inside the dialog, clear of its edges", g && { inset: g.inset, inside: g.inside });
    check(g?.long && (await scrollsToEnd(p)), "…and the long page scrolls to its end inside the dialog");
    await p.shot(`${SHOTS}/help-legal-terms-desk.png`);
    check(await close(p), "Escape closes it");
    check(await p.eval(`!!document.querySelector('.help-legal')`), "…back on Help & tour");

    g = await read(p, "Privacy");
    check(g?.title === "Privacy" && /no telemetry/.test(g?.text) && /Deleting your data/.test(g?.text), "Privacy: no telemetry, what goes where, deleting your data", g && { title: g.title, error: g.error });
    check(await close(p), "Escape closes it");

    g = await read(p, "Open-source licences");
    check(g?.title === "Open-source licences" && g.tables >= 2 && /MIT OR Apache-2\.0/.test(g?.text) && /Apache License 2\.0/.test(g?.text) && /cloudflared/.test(g?.text), "Open-source licences: the packages by licence and what is downloaded instead", g && { title: g.title, tables: g.tables });
    check(g?.pageFits, "…the long lists don't widen the page");
    await p.shot(`${SHOTS}/help-legal-licences-desk.png`);
    check(await close(p), "Escape closes it");
    check(p.errors.length === 0, "desktop: no errors", p.errors);
    await p.close();
  }

  // ── the phone, folded and unfolded, dark and light ──
  for (const [name, w, h] of [["cover", 344, 882], ["fold", 673, 841]]) {
    for (const theme of ["dark", "light"]) {
      const p = await device();
      await p.viewport(w, h, true, 2.625);
      await signIn(p, `Legal ${name} ${theme}`);
      await p.theme(theme);
      await openHelp(p);
      const fits = await p.eval(`(() => { const b = document.querySelector('.settings-body'); return !!b && b.scrollWidth <= b.clientWidth + 1; })()`);
      check(fits && (await legal(p))?.links.length === 3, `${name} ${theme}: the Legal disclosure fits the width`);
      await p.eval(`document.querySelector('.help-legal')?.scrollIntoView({ block: 'center' })`);
      await sleep(300);
      await p.shot(`${SHOTS}/help-legal-${name}-${theme}.png`);
      for (const doc of ["Terms of use", "Open-source licences"]) {
        const g = await read(p, doc);
        check(!!g && !g.error && g.pageFits && g.left >= -1 && g.right <= g.vw + 1 && g.inset >= 12, `${name} ${theme}: ${doc} fits the screen, clear of its edges`, g && { left: g.left, right: g.right, vw: g.vw, pageFits: g.pageFits, inset: g.inset });
        check(await scrollsToEnd(p), `${name} ${theme}: ${doc} scrolls to its end`);
        if (doc === "Open-source licences") await p.shot(`${SHOTS}/help-legal-licences-${name}-${theme}.png`);
        check(await close(p), `${name} ${theme}: ${doc} closes`);
      }
      check(p.errors.length === 0, `${name} ${theme}: no errors`, p.errors);
      await p.close();
    }
  }
  finish();
});
