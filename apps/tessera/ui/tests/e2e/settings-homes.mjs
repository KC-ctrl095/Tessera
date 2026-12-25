// Settings in nine sections and Help & tour, every setting in exactly one of them.
// What each section holds on its surface, what waits one step deeper, the pages it leads to, plain
// words, what counts for this device only, one pattern for all of them (headings over their cards,
// nothing in a second box, one arrow for what unfolds), and (walking every section and page) that each
// setting's control appears once. Desktop, a folded phone (344 px) and an unfolded one; dark and light.
import { SHOTS, check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";

const ui = (p, js) => p.eval(`__mod('lib/ui.ts').then((u) => { ${js} })`);
const open = async (p, tab, ready = ".settings-body > *") => {
  await ui(p, `u.openSettings('${tab}')`);
  await p.waitFor(`document.querySelector(${JSON.stringify(ready)})`, 8000).catch(() => {});
  await sleep(700);
};
const titles = (p) => p.eval(`[...document.querySelectorAll('.settings-body .setting-title')].filter((e) => e.getClientRects().length).map((e) => e.textContent.trim())`);
const scopes = (p) => p.eval(`[...document.querySelectorAll('.settings-body .setting-scope')].filter((e) => e.getClientRects().length).map((e) => e.textContent.trim())`);
const disclosures = (p) => p.eval(`[...document.querySelectorAll('.settings-body .disclosure')].map((d) => d.textContent.trim())`);
const openMore = (p, re) => p.eval(`(() => { const d = [...document.querySelectorAll('.settings-body .disclosure')].find((x) => ${re}.test(x.textContent)); if (d && d.getAttribute('aria-expanded') !== 'true') d.click(); return !!d; })()`);
/** What breaks the pattern of every page (kit.tsx, "One pattern for every page" in ux-ia.css), by its words. */
const PATTERN = `(() => {
  const body = document.querySelector('.settings-body'), odd = [];
  const seen = (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
  const say = (what, e) => { const s = what + ': ' + (e.textContent.trim().slice(0, 40) || e.className); if (!odd.includes(s)) odd.push(s); };
  // What is drawn as a card: accounts are rows of one, with the class but without the frame.
  for (const e of body.querySelectorAll('.card .card')) if (seen(e) && getComputedStyle(e).boxShadow !== 'none') say('a card in a card', e);
  for (const e of body.querySelectorAll('.card .setting-scope')) if (seen(e)) say('a heading inside its card', e);
  for (const e of body.querySelectorAll('.disclosure, summary')) {
    if (!seen(e)) continue;
    const signs = e.querySelectorAll('svg'), words = document.createRange();
    if (e.matches('summary') && getComputedStyle(e).display === 'list-item' && getComputedStyle(e).listStyleType !== 'none') say("the browser's own triangle", e);
    if (!e.querySelector('.unfold')) { say('no arrow', e); continue; }
    const text = [...e.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim());
    if (text) { words.selectNodeContents(text); if (words.getBoundingClientRect().left > e.querySelector('.unfold').getBoundingClientRect().left) say('the arrow before the words', e); }
  }
  const small = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  for (let n; (n = small.nextNode()); ) if (n.textContent.trim() && seen(n.parentElement) && parseFloat(getComputedStyle(n.parentElement).fontSize) < 11.99) say('text under 12 px', n.parentElement);
  return odd;
})()`;
/** Choices beside each other are as tall as the longest of them needs, and fill their row. */
const CHOICES = `(() => {
  const odd = [], cards = [...document.querySelectorAll('.settings-body .perm-card')].filter((e) => e.getClientRects().length);
  for (const group of new Set(cards.map((e) => e.parentElement))) {
    const end = group.getBoundingClientRect().right, rows = new Map();
    for (const e of cards.filter((c) => c.parentElement === group)) { const top = Math.round(e.getBoundingClientRect().top); rows.set(top, [...(rows.get(top) ?? []), e]); }
    for (const row of rows.values()) {
      const spare = Math.min(...row.map((e) => e.getBoundingClientRect().bottom - parseFloat(getComputedStyle(e).paddingBottom) - e.lastElementChild.getBoundingClientRect().bottom));
      const hole = end - Math.max(...row.map((e) => e.getBoundingClientRect().right));
      if (spare > 2 || hole > 2) odd.push(row.map((e) => e.innerText.trim().split('\\n')[0]).join(', ') + ': ' + Math.round(spare) + ' px too tall, ' + Math.round(hole) + ' px empty beside');
    }
  }
  return odd;
})()`;
const noSideScroll = (p) => p.eval(`(() => { const b = document.querySelector('.settings-body'); return b.scrollWidth <= b.clientWidth + 1; })()`);

run(async () => {
  await mock("/__mock/reset");

  // ── a computer: what each section holds ──
  {
    const p = await device();
    await p.viewport(1440, 900);
    await signIn(p, "Settings homes");
    await p.theme("dark");

    // Appearance: theme, text size, accent colour, spacing, suggestions; what tiles do one step deeper.
    await open(p, "appearance", ".theme-cards");
    let t = await titles(p);
    check((await p.eval(`document.querySelector('.settings-body .theme-cards')?.getAttribute('aria-label')`)) === "Theme" && ["Text size", "Accent colour", "Spacing", "Suggestions on new chats"].every((x) => t.includes(x)) && !t.includes("Space between tiles"), "Appearance: theme, text size, accent colour, spacing and suggestions on top", t);
    check((await scopes(p))[0] === "This device", "…under “This device”: other devices keep their own", await scopes(p));
    const accents = await p.eval(`[...document.querySelectorAll('.accent-swatch')].map((b) => b.getAttribute('aria-label'))`);
    check(JSON.stringify(accents) === JSON.stringify(["Gold", "Blue", "Green", "Clay", "Plum", "Stone"]), "accent colours in plain words", accents);
    await p.click('.accent-swatch[aria-label="Blue"]');
    await sleep(200);
    check((await p.eval(`JSON.parse(localStorage.getItem('tessera.prefs')).accent`)) === "lapis", "picking one keeps it on this device");
    await p.click('.accent-swatch[aria-label="Gold"]');
    check(await openMore(p, /Tiles and files/), "Tiles and files one step deeper");
    await sleep(250);
    t = await titles(p);
    check(["Space between tiles", "Dim other tiles", "Focus follows the mouse", "Where files open"].every((x) => t.includes(x)), "…space between tiles, dim other tiles, focus follows the mouse, where files open", t);
    await p.shot(`${SHOTS}/settings-homes-appearance-desk.png`);

    // Notifications (a browser): agents' messages, scheduled reminders, one test.
    await open(p, "notifications", ".ux-alert-settings");
    check(await openMore(p, /More/), "Notifications has one step to the rest");
    await p.waitFor(`document.querySelector('#notification-reminders')`);
    check((await p.eval(`[...document.querySelectorAll('.notify-tests button')].map((b) => b.textContent).join('|')`)) === "This device|All devices", "Notifications: a test for this device, or for all of them");

    // Models: one control for the model new chats use; services one line each; roles under More (usage is a section of its own).
    await open(p, "models", ".default-model");
    t = await titles(p);
    check(t[0] === "Model for new chats", "Models: the model for new chats first", t);
    check(!(await p.eval(`[...document.querySelectorAll('.settings-body button')].some((b) => /Make default/.test(b.textContent))`)), "…its one control (no Make default on models)");
    check(!(await p.eval(`!!document.querySelector('.settings-body .connect-grid')`)) && (await p.eval(`!!document.querySelector('.models-connected .setting-head .btn')`)), "connecting another service is one button away (Connect)");
    await p.click(".models-connected .setting-head .btn");
    await sleep(300);
    const connect = await p.eval(`[...document.querySelectorAll('.connect-card-btn .cc-title')].map((e) => e.textContent)`);
    check(connect.includes("Another API service") && connect.includes("Local model server") && !connect.includes("Another provider"), "…offering services in plain words", connect);
    check(!(await p.eval(`[...document.querySelectorAll('.settings-body .page-row .setting-title')].map((e) => e.textContent)`)).some((t) => /Usage/.test(t)), "Models has no Usage row (Usage is its own section)");
    check((await disclosures(p)).some((d) => /Background models/.test(d)), "Background models: the models for titles, summaries and memory", await disclosures(p));
    await p.shot(`${SHOTS}/settings-homes-models-desk.png`);
    // Usage: a section of its own, right after Models.
    await open(p, "usage", ".usage .kpi");
    check((await p.eval(`document.querySelector('.settings-head h3')?.textContent`)) === "Usage" && !(await p.eval(`!!document.querySelector('.settings-crumb')`)), "Usage opens as a section of its own (no crumb)");
    check((await p.eval(`document.querySelector('.settings-tab.active')?.dataset.tab`)) === "usage", "…marked in the side list");

    // Privacy & safety: freedom, two pages, bots helping chats; the rest under More protections.
    await open(p, "safety", ".sec-list");
    t = await titles(p);
    check(t.includes("How much freedom should new chats get?") && t.includes("Passwords & keys") && t.includes("What commands can reach") && t.includes("Can chats ask your bots for help?"), "Privacy & safety: freedom, Passwords & keys, What commands can reach, your bots helping", t);
    check(!t.includes("Sandbox") && !t.includes("Ask before writing elsewhere?"), "…the sandbox on its page, the finer switches under More protections", t);
    check(await openMore(p, /More protections/), "More protections opens the finer settings");
    await sleep(250);
    t = await titles(p);
    check(["Ask before writing elsewhere?", "Encrypted connections", "Always out of reach of commands"].every((x) => t.includes(x)), "…ask before writing elsewhere, encrypted connections, what is always out of reach", t);
    await p.shot(`${SHOTS}/settings-homes-safety-desk.png`);

    // Memory & skills; Web & voice; Devices (Activity a page); Connection; Help & tour.
    await open(p, "memory", "#set-skills");
    const lists = await p.eval(`[...document.querySelectorAll('.kept-lists > .profile-shelf > .disclosure')].map((b) => b.childNodes[0].textContent.trim())`);
    check(lists.join() === "Shared profile,Personal,Shared work memory,Saved skills" && await p.eval(`!document.querySelector('.kept-text, .skill-list, .mem-text')`), "Memory & skills: four lists by name, what is in them folded away", lists);
    const sizes = [];
    for (const shelf of ["memory", "user", "personal"]) {
      await p.click(`.profile-shelf[data-shelf="${shelf}"] .disclosure`);
      await p.clickText(`.profile-shelf[data-shelf="${shelf}"] button`, "Edit as text");
      await p.waitFor(`document.querySelector('.ux-know-editor .counter')`);
      sizes.push(await p.eval(`document.querySelector('.ux-know-editor .counter').textContent.trim()`));
      await p.click('.ux-know-editor .modal-close');
    }
    check(sizes.length === 3 && sizes.every((s, i) => s.endsWith(` of ${[2200, 1375, 1375][i].toLocaleString()} characters`) && /^\d/.test(s)), "Work and both profiles, edited as text, show their own size and limit", sizes);
    await open(p, "web", "#set-voice");
    check(await p.eval(`!!document.querySelector('.search-choice') && !!document.querySelector('#set-voice')`), "Web & voice: web search, the browser and voice typing");
    check((await disclosures(p)).includes('Search service keys') && await p.eval(`!document.querySelector('.search-key-form')`), "…search service keys under a closed disclosure");
    await open(p, "devices", ".dev-list");
    check((await p.eval(`[...document.querySelectorAll('.settings-body .page-row .setting-title')].map((e) => e.textContent)`)).includes("Activity"), "Devices: Activity is a page of it");
    await open(p, "connection", ".server-card");
    t = await scopes(p);
    check(t.join() === "This device,Home network,Away from home,Web browsers", "Connection: this device, the home network, away from home, web browsers, each once", t);
    await open(p, "help", ".help-guides");
    const help = await p.eval(`({ rows: [...document.querySelectorAll('.settings-body .setting-title')].map((e) => e.textContent.trim()), guides: document.querySelectorAll('.help-guides li').length, updates: document.querySelectorAll('.settings-tab[data-tab="updates"], .settings-body [id*="update"]').length })`);
    check(["Take the tour", "Keyboard shortcuts"].every((x) => help.rows.includes(x)) && !["Set up Tessera", "Connect an AI", "Suggestions on new chats"].some((x) => help.rows.includes(x)) && help.guides >= 5 && help.updates === 1, "Help & tour: the tour, shortcuts and guides, Updates only in the list beside it, and no setup that is done", help);
    await p.shot(`${SHOTS}/settings-homes-help-desk.png`);

    // Every setting in exactly one place: walk every section and page with each More open, and count.
    const seen = {};
    const odd = {}, loose = {};
    for (const tab of ["appearance", "notifications", "models", "usage", "safety", "secrets", "commands", "memory", "web", "devices", "activity", "connection", "updates", "help"]) {
      await open(p, tab);
      await sleep(400);
      await p.eval(`document.querySelectorAll('.settings-body .disclosure[aria-expanded="false"]').forEach((d) => d.click())`);
      await sleep(400);
      for (const x of await titles(p)) (seen[x] ??= []).push(tab);
      // One pattern for all: the bells' and the bots' own forms aside, which other files draw.
      const at = await p.eval(PATTERN);
      if (at.length) odd[tab] = at;
      const cards = await p.eval(CHOICES);
      if (cards.length) loose[tab] = cards;
    }
    check(!Object.keys(odd).length, "every page has the same shape: headings over their cards, no card in a card, ⌄ after the words, no text under 12 px", odd);
    check(!Object.keys(loose).length, "choices beside each other are as tall as their words need and fill their row", loose);
    const twice = Object.entries(seen).filter(([k, v]) => v.length > 1 && !["Folders"].includes(k));
    check(twice.length === 0, "no setting is shown in two places", twice);
    for (const k of ["How much freedom should new chats get?", "Keep passwords and keys out of chats", "Model for new chats", "Text size", "Accent colour", "Suggestions on new chats"]) check((seen[k] ?? []).length === 1, `“${k}” has one home (${(seen[k] ?? []).join()})`, seen[k]);
    check(!seen["Can agents look at whiteboards?"] || seen["Can agents look at whiteboards?"].join() === "safety", "whiteboard pictures (where offered) live in Privacy & safety");
    check(p.errors.length === 0, "desktop: no errors", p.errors);
    await p.close();
  }

  // ── every section on a phone, folded and unfolded, dark and light ──
  for (const [name, w, h] of [["cover", 344, 882], ["fold", 673, 841]]) {
    for (const theme of ["dark", "light"]) {
      const p = await device();
      await p.viewport(w, h, true, 2.625);
      await signIn(p, `Settings homes ${name} ${theme}`);
      await p.theme(theme);
      const loose = {};
      for (const tab of ["appearance", "notifications", "models", "safety", "secrets", "commands", "memory", "web", "devices", "connection", "updates", "help"]) {
        await open(p, tab);
        await sleep(300);
        const fits = await noSideScroll(p);
        if (!fits || ["appearance", "models", "safety", "help"].includes(tab)) await p.shot(`${SHOTS}/settings-homes-${tab}-${name}-${theme}.png`);
        check(fits, `${name} ${theme}: ${tab} fits the width`);
        const cards = await p.eval(CHOICES);
        if (cards.length) loose[tab] = cards;
      }
      check(!Object.keys(loose).length, `${name} ${theme}: choices are as tall as their words need and fill their row`, loose);
      // Opened again at no particular section (here from Help & tour): the folded phone shows its list.
      await ui(p, `u.openSettings()`);
      await sleep(600);
      await p.shot(`${SHOTS}/settings-homes-list-${name}-${theme}.png`);
      const view = await p.eval(`document.querySelector('.settings-layout')?.dataset.view ?? null`);
      check(name === "cover" ? view === "list" : view === null, `${name} ${theme}: opened at no section, ${name === "cover" ? "the list of sections" : "the side list beside Appearance"}`, view);
      check(p.errors.length === 0, `${name} ${theme}: no errors`, p.errors);
      await p.close();
    }
  }

  // ── the desktop list, light ──
  {
    const p = await device();
    await p.viewport(1440, 900);
    await signIn(p, "Settings homes light");
    await p.theme("light");
    await open(p, "appearance", ".theme-cards");
    await p.shot(`${SHOTS}/settings-homes-appearance-desk-light.png`);
    await open(p, "safety", ".sec-list");
    await p.shot(`${SHOTS}/settings-homes-safety-desk-light.png`);
    await open(p, "models", ".default-model");
    await p.shot(`${SHOTS}/settings-homes-models-desk-light.png`);
    check(p.errors.length === 0, "desktop light: no errors", p.errors);
    await p.close();
  }
  finish();
});
