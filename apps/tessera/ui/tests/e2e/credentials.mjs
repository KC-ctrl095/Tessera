// Settings → Passwords & keys. Values are never shown again (not in
// the page, not in a reply), yet everything can be edited: replace a value
// (an empty field keeps it), rename, "Who can use it" (any chat / only these
// bots) and where (this server / machines), delete with a confirm. The bot
// editor shows what a bot can use. Desktop, phone, folded phone and
// unfolded phone, dark and light. (The saving choice, the groups,
// search and chats' cards: secret-saving.mjs.)
import { SHOTS, check, device, finish, mock, openMore, run, signIn, sleep, wsClient } from "./cdp.mjs";

// The mock's seeded values (dev/mock-server.mjs seedSecrets) and a new one.
const VALUES = ["mock-password", "octo-user", "JBSWY3DPEHPK3PXP", "owm_mock", "sk_test_mock", "whsec_mock", "mock-switch-pass"];
const NEW_PASS = "Fresh-Pass-7731!";
const FORGE = "bot_forge1";

run(async () => {
  await mock("/__mock/reset");
  const ws = await wsClient("credentials script");
  const list = async () => (await ws.rpc("list_secrets")).result;
  const stored = async (name, field, value) => (await ws.rpc("mock_secret_check", { name, field, value })).result;
  const p = await device();
  await p.viewport(1440, 900);
  await signIn(p, "Credentials desktop");
  const open = async () => {
    await p.eval(`__mod('lib/ui.ts').then(m => m.openSettings('secrets'))`);
    await p.waitFor(`document.querySelector('.secret-item')`, 8000);
    await sleep(300);
  };
  /** Nothing on the page holds a stored value: text, attributes or input values. */
  const leaks = () =>
    p.eval(`(() => { const html = document.documentElement.outerHTML + [...document.querySelectorAll('input, textarea')].map(i => i.value).join(' '); return ${JSON.stringify([...VALUES, NEW_PASS])}.filter(v => html.includes(v)); })()`);
  const fill = (sel, text) =>
    p.eval(`(() => { const i = document.querySelector(${JSON.stringify(sel)}); i.focus(); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, ${JSON.stringify(text)}); i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  const row = (name) => `.secret-item[data-name="${name}"]`;
  const edit = async (name) => {
    await p.click(`${row(name)} .secret-actions [aria-label^="Edit "]`);
    await p.waitFor(`document.querySelector('${row(name)}.editing form')`, 4000);
    await sleep(200);
  };
  const save = async () => {
    await p.clickText(".secret-item.editing .form-actions .btn-primary", "Save changes");
    await sleep(700);
  };

  // ── the list ──
  await open();
  const wire = JSON.stringify(await list());
  check(VALUES.every((v) => !wire.includes(v)), "list_secrets carries no value", wire.slice(0, 300));
  // A page of Privacy & safety: its title, with its section marked in the list.
  const tab = await p.eval(`({ title: document.querySelector('.settings-head h3')?.textContent.trim(), crumb: document.querySelector('.settings-crumb')?.textContent })`);
  check(tab.title === "Passwords & keys" && tab.crumb === "Privacy & safety", "the page is called Passwords & keys, in Privacy & safety", tab);
  // A row says what the login is for and what is special about it; the rest after pressing it.
  const readRows = () => p.eval(`[...document.querySelectorAll('.secret-item')].map(r => ({ name: r.dataset.name, title: r.querySelector('.secret-title')?.textContent, line: r.querySelector('.secret-meta')?.textContent, who: r.querySelector('.cred-who')?.textContent, where: r.querySelector('.cred-where')?.textContent, vars: [...r.querySelectorAll('.var-chip')].map(c => c.textContent) }))`);
  let rows = await readRows();
  let sw = rows.find((r) => r.name === "SWITCH_ADMIN"), gh = rows.find((r) => r.name === "GITHUB");
  check(/^Only Forge · Desktop · /.test(sw?.line ?? "") && !/Only|This server/.test(gh?.line ?? "-Only"), "a row says only what is not as usual: Only Forge, on Desktop", { sw, gh });
  check(rows.every((r) => r.title && !r.vars.length && !r.who && !/\$/.test(r.title + r.line)), "no $ name, no more facts before a row is pressed", rows);
  for (const name of ["SWITCH_ADMIN", "GITHUB"]) await p.click(`${row(name)} .secret-open`);
  rows = await readRows();
  sw = rows.find((r) => r.name === "SWITCH_ADMIN");
  gh = rows.find((r) => r.name === "GITHUB");
  check(sw?.who === "Only Forge, without asking first" && sw?.where === "Desktop", "pressed, a bot-only key says who and where: Only Forge, Desktop", sw);
  check(gh?.who === "Any chat, each chat asks before it first uses it" && gh?.where === "This server" && gh.vars.includes("$GITHUB_PASSWORD") && gh.vars.length === 3, "an older key reads as any chat, asking first, on this server, with the names commands know it by", gh);
  check((await leaks()).length === 0, "no value anywhere on the page", await leaks());
  await p.shot(`${SHOTS}/cred-list-desk-dark.png`);

  // ── edit without seeing: saved fields only offer Replace… ──
  await edit("GITHUB");
  const fields = await p.eval(`[...document.querySelectorAll('.secret-item.editing .sfield')].map(f => ({ k: f.dataset.field, saved: !!f.querySelector('.cred-saved'), input: !!f.querySelector('.sv input') }))`);
  const savedOnes = fields.filter((f) => f.saved).map((f) => f.k).sort();
  check(savedOnes.join() === "password,totp,username", "saved fields show “saved” with Replace…, no input", fields);
  check((await leaks()).length === 0, "the editor shows no value, length or hint", await leaks());
  const filled = await p.eval(`[...document.querySelectorAll('.secret-item.editing .sfield input')].filter(i => i.value).length`);
  check(filled === 0, "no value input starts filled", filled);
  await p.shot(`${SHOTS}/cred-edit-desk-dark.png`);

  // Scope: only Forge; description changes; values untouched (blank keeps).
  await fill(".secret-item.editing .grid2 label:first-child input", "GitHub (work)");
  await p.clickText(".secret-item.editing .access-mode", "Only these bots");
  await sleep(200);
  const warn = await p.eval(`!!document.querySelector('.secret-item.editing .access .warn-text')`);
  check(warn, "only-bots with none picked warns that nothing can use it");
  await p.clickText(".secret-item.editing .access-bot", "Forge");
  await sleep(150);
  const askShown = await p.eval(`!!document.querySelector('.secret-item.editing .cred-ask')`);
  check(!askShown, "bots have no first-use command approval, so the ask switch goes away");
  check(await p.eval(`document.querySelector('.secret-item.editing .access').textContent.includes('without asking first')`), "a bot-only grant plainly says that nobody is asked");
  await p.shot(`${SHOTS}/cred-scope-desk-dark.png`);
  await save();
  check(await p.eval(`document.querySelector('.dialog-text')?.textContent.includes('can send it anywhere')`), "…and before it is saved, that a command can send the value anywhere");
  await p.clickText(".dialog-actions button[type=submit]", "Save bot access");
  await p.waitFor(`!document.querySelector('.secret-item.editing')`);
  let g = (await list()).find((s) => s.name === "GITHUB");
  check(g?.description === "GitHub (work)" && JSON.stringify(g?.bots) === JSON.stringify([FORGE]), "saved: description and Only Forge", g);
  check((await stored("GITHUB", "password", "mock-password")) && (await stored("GITHUB", "username", "octo-user")), "values kept when their fields were left alone");

  // Replace one value; an opened-but-empty Replace keeps the other.
  await edit("GITHUB");
  await p.clickText('.secret-item.editing .sfield[data-field="password"] .cred-replace', "Replace");
  await sleep(150);
  await fill('.secret-item.editing .sfield[data-field="password"] input', NEW_PASS);
  await p.clickText('.secret-item.editing .sfield[data-field="username"] .cred-replace', "Replace");
  await sleep(150);
  await save();
  check(await stored("GITHUB", "password", NEW_PASS), "Replace… sets the new password");
  check(await stored("GITHUB", "username", "octo-user"), "an empty replacement keeps the saved username");
  check((await leaks()).length === 0, "the new value isn't on the page after saving", await leaks());

  // Back to any chat.
  await edit("GITHUB");
  await p.clickText(".secret-item.editing .access-mode", "Any chat");
  await save();
  g = (await list()).find((s) => s.name === "GITHUB");
  check(g && g.bots === undefined, "Any chat again (no bots list)", g);

  // ── where: a machine-only key ──
  await edit("SWITCH_ADMIN");
  const places = await p.eval(`[...document.querySelectorAll('.secret-item.editing .cred-place')].map(b => ({ t: b.textContent, on: b.getAttribute('aria-pressed') }))`);
  check(places.find((x) => x.t.startsWith("This server"))?.on === "false" && places.find((x) => x.t.startsWith("Desktop"))?.on === "true", "where: Desktop ticked, this server not", places);
  await p.clickText(".secret-item.editing .cred-place", "Desktop");
  await sleep(150);
  check(await p.eval(`document.querySelector('.secret-item.editing .warn-text[role=status]')?.textContent.includes('No chat can use it unless you allow it somewhere.')`), "no place ticked: a warning");
  await p.clickText(".secret-item.editing .cred-place", "nas");
  await save();
  const swi = (await list()).find((s) => s.name === "SWITCH_ADMIN");
  check(JSON.stringify(swi?.on_machines) === JSON.stringify(["dev_nas"]) && swi?.on_server === false && JSON.stringify(swi?.bots) === JSON.stringify([FORGE]), "saved: only on nas, still only Forge", swi);

  // ── rename, with the warning ──
  await edit("OPENWEATHER_KEY");
  await fill('.secret-item.editing input[aria-label="Name"]', "OPENWEATHER_API_KEY");
  await sleep(200);
  const renameWarn = await p.eval(`document.querySelector('.secret-item.editing .cred-rename')?.textContent ?? ''`);
  check(/\$OPENWEATHER_KEY becomes \$OPENWEATHER_API_KEY/.test(renameWarn), "renaming says what changes for agents", renameWarn);
  await p.shot(`${SHOTS}/cred-rename-desk-dark.png`);
  await save();
  const names = (await list()).map((s) => s.name);
  check(names.includes("OPENWEATHER_API_KEY") && !names.includes("OPENWEATHER_KEY"), "renamed", names);
  check(await stored("OPENWEATHER_API_KEY", "value", "owm_mock"), "its value came along");

  // ── delete asks first ──
  await p.click(`${row("STRIPE_TEST")} .icon-btn.danger`);
  await sleep(400);
  const dlg = await p.eval(`document.querySelector('.dialog-body') ? { body: document.querySelector('.dialog-text')?.textContent ?? '', danger: !!document.querySelector('.dialog-actions .btn-danger') } : null`);
  check(!!dlg && dlg.danger && /Agents that use it stop getting it, and it can't be undone/.test(dlg.body), "delete asks, saying what stops working", dlg);
  await p.click(".dialog-actions .btn:not([type=submit])");
  await sleep(300);
  check((await list()).some((s) => s.name === "STRIPE_TEST"), "Cancel keeps it");
  await p.click(`${row("STRIPE_TEST")} .icon-btn.danger`);
  await sleep(400);
  await p.click(".dialog-actions button[type=submit]");
  await sleep(600);
  check(!(await list()).some((s) => s.name === "STRIPE_TEST"), "confirmed: deleted");

  // ── a new key, only for a bot ──
  await p.click(".cred-add");
  await sleep(300);
  await p.clickText(".menu-item", "Key or token");
  await p.waitFor(`document.querySelector('.secret-card form')`);
  await fill(".secret-card .grid2 label:first-child input", "Home Assistant");
  await fill('.secret-card .sfield[data-field="value"] input', "ha-token-0000-1111");
  await p.clickText(".secret-card .access-mode", "Only these bots");
  await p.clickText(".secret-card .access-bot", "Forge");
  await p.clickText(".secret-card .form-actions .btn-primary", "Save");
  await p.clickText(".dialog-actions button[type=submit]", "Save bot access");
  await p.waitFor(`!document.querySelector('.secret-card form')`);
  const ha = (await list()).find((s) => s.name === "HOME_ASSISTANT_TOKEN");
  check(!!ha && JSON.stringify(ha.bots) === JSON.stringify([FORGE]) && ha.on_server, "a new key, only for Forge, on this server", ha);
  check(!(await p.eval(`document.documentElement.outerHTML.includes('ha-token-0000-1111')`)), "its value is gone from the page once saved");

  // ── the bot editor: every password and key Forge can use, each switched there and saved with the bot ──
  const credRows = () => p.eval(`[...document.querySelectorAll('.be-creds .be-cred')].map(r => ({ name: r.dataset.name, kind: r.dataset.kind, on: r.querySelector('.toggle')?.getAttribute('aria-checked') }))`);
  const flip = (name) => p.eval(`document.querySelector('.be-cred[data-name="${name}"] .toggle').click()`);
  const forge = async () => (await ws.rpc("list_bots")).result.find((x) => x.id === FORGE);
  await p.eval(`__mod('lib/ui.ts').then(m => { m.setSettingsTab(null); m.openBotEditor(${JSON.stringify(FORGE)}); })`);
  await p.waitFor(`document.querySelector("#bot-passwords")`);
  await p.click("#bot-passwords");
  await p.waitFor(`document.querySelector('.be-creds .be-cred')`, 8000);
  await sleep(500);
  check(await p.eval(`document.querySelector('.be-cred[data-name="HOME_ASSISTANT_TOKEN"]').textContent.includes('No first-use approval') && document.querySelector('.be-cred[data-name="HOME_ASSISTANT_TOKEN"]').textContent.includes('not just the listed sites')`), "the bot editor shows the no-approval loosening and site limit");
  let cr = await credRows();
  check(cr.find((c) => c.name === "SWITCH_ADMIN")?.on === "true" && cr.find((c) => c.name === "HOME_ASSISTANT_TOKEN")?.on === "true", "Forge's editor: the keys kept for it, switched on", cr);
  check(cr.find((c) => c.name === "GITHUB")?.kind === "open" && cr.find((c) => c.name === "GITHUB")?.on === "true", "…and the ones any chat may use, each with its own switch (made before the setting: all on)", cr);
  check(!!(await p.eval(`document.querySelector('.be-cred-legacy')`)), "…saying it was made before the setting");
  await p.eval(`document.querySelector('.be-creds').scrollIntoView({ block: 'center' })`);
  await p.shot(`${SHOTS}/cred-bot-desk-dark.png`);
  await flip("HOME_ASSISTANT_TOKEN");
  await flip("GITHUB");
  await sleep(400);
  check(JSON.stringify((await list()).find((s) => s.name === "HOME_ASSISTANT_TOKEN")?.bots) === JSON.stringify([FORGE]) && !(await forge()).secrets, "nothing changes until Save");
  await p.clickText(".be-actions .btn-primary", "Save");
  await sleep(900);
  const ha2 = (await list()).find((s) => s.name === "HOME_ASSISTANT_TOKEN");
  check(JSON.stringify(ha2?.bots) === "[]" && (await stored("HOME_ASSISTANT_TOKEN", "value", "ha-token-0000-1111")), "Save: Forge is off that key's list, its value kept", ha2);
  const fs = (await forge()).secrets;
  check(fs?.default === true && fs?.each?.GITHUB === false && Object.keys(fs.each).length === 1, "…and Forge's own choice: every open one except GitHub", fs);
  await p.eval(`__mod('lib/ui.ts').then(m => m.openBotEditor(${JSON.stringify(FORGE)}))`);
  await p.waitFor(`document.querySelector("#bot-passwords")`);
  await p.click("#bot-passwords");
  await p.waitFor(`document.querySelector('.be-creds .be-cred')`, 8000);
  await sleep(500);
  cr = await credRows();
  check(cr.find((c) => c.name === "GITHUB")?.on === "false" && cr.find((c) => c.name === "HOME_ASSISTANT_TOKEN")?.on === "false" && !(await p.eval(`document.querySelector('.be-cred-legacy')`)), "opened again, it shows what was saved", cr);
  check(await p.eval(`document.querySelector('#bot-passwords .be-cred-count')?.textContent === '${cr.filter((r) => r.on === "true").length} of ${cr.length} available' && !document.querySelector('.be-creds .bot-fold-body').textContent.includes('It can use')`), "…and the heading alone counts what it can use");
  await p.eval(`__mod('lib/ui.ts').then(m => m.setBotEditor(null))`);
  await sleep(300);

  // ── a new bot: none of them until switched on, chosen before it exists ──
  await p.eval(`__mod('lib/ui.ts').then(m => m.openBotEditor(null))`);
  await p.waitFor(`document.querySelector('.be-name')`, 8000);
  await fill(".be-name", "Keeper");
  await openMore(p);
  await p.waitFor(`document.querySelector("#bot-passwords")`);
  await p.click("#bot-passwords");
  await p.waitFor(`document.querySelector('.be-creds .be-cred')`, 8000);
  await sleep(400);
  cr = await credRows();
  check(cr.length > 0 && cr.every((c) => c.on === "false"), "a new bot starts with none", cr);
  check((await p.eval(`document.querySelector('.be-cred-later .toggle')?.getAttribute('aria-checked')`)) === "false", "…nor the ones saved later");
  await flip("GITHUB");
  await flip("HOME_ASSISTANT_TOKEN");
  await sleep(200);
  await p.clickText(".be-actions .btn", "Create and edit");
  await sleep(1200);
  const keeper = (await ws.rpc("list_bots")).result.find((x) => x.name === "Keeper");
  check(keeper?.secrets?.default === false && keeper?.secrets?.each?.GITHUB === true, "created with GitHub", keeper?.secrets);
  check((await list()).find((s) => s.name === "HOME_ASSISTANT_TOKEN")?.bots?.includes(keeper?.id), "…and on the Home Assistant key's list");
  await p.eval(`__mod('lib/ui.ts').then(m => m.setBotEditor(null))`);
  await sleep(300);

  // ── light theme, desktop ──
  await p.theme("light");
  await open();
  await p.shot(`${SHOTS}/cred-list-desk-light.png`);
  await edit("SWITCH_ADMIN");
  await p.shot(`${SHOTS}/cred-edit-desk-light.png`);
  check(p.errors.length === 0, "desktop: no errors", p.errors);
  await p.close();

  // ── phone, folded phone and unfolded phone ──
  for (const [name, w, h, theme] of [["phone", 412, 915, "dark"], ["phone", 412, 915, "light"], ["folded", 344, 882, "dark"], ["folded", 344, 882, "light"], ["fold", 884, 1104, "dark"], ["fold", 884, 1104, "light"]]) {
    const m = await device();
    await m.viewport(w, h, true, 2);
    await signIn(m, `Credentials ${name} ${theme}`);
    await m.theme(theme);
    await m.eval(`__mod('lib/ui.ts').then(u => { u.setDrawerOpen?.(false); u.openSettings('secrets'); })`);
    await m.waitFor(`document.querySelector('.secret-item')`, 8000);
    await sleep(600);
    await m.shot(`${SHOTS}/cred-list-${name}-${theme}.png`);
    const over = await m.eval(`(() => { const b = document.querySelector('.settings-body'); return b.scrollWidth - b.clientWidth; })()`);
    check(over <= 1, `${name} ${theme}: the list fits the width`, over);
    // Every row's parts stay inside it: name, actions, variables, details.
    await m.eval(`document.querySelectorAll('.secret-item .secret-open').forEach(b => b.click())`);
    await sleep(300);
    const spill = await m.eval(`[...document.querySelectorAll('.secret-item')].flatMap(r => { const b = r.getBoundingClientRect(); return [...r.querySelectorAll('.secret-title, .secret-meta, .secret-actions, .var-chip, .secret-facts > *')].filter(e => { const x = e.getBoundingClientRect(); return x.right > b.right + 1 || x.left < b.left - 1; }).map(e => r.dataset.name + ':' + e.className); })`);
    check(spill.length === 0, `${name} ${theme}: nothing spills out of a row, pressed or not`, spill);
    const cut = await m.eval(`[...document.querySelectorAll('.secret-title, .secret-open .secret-meta')].filter(e => e.scrollWidth > e.clientWidth + 1 || getComputedStyle(e).textOverflow === 'ellipsis').map(e => e.textContent)`);
    check(cut.length === 0, `${name} ${theme}: the name a person gave stands there in full`, cut);
    const actions = await m.eval(`(() => { const r = document.querySelector('.secret-item[data-name="GITHUB"]'); const t = r.querySelector('.secret-open').getBoundingClientRect(); const a = r.querySelector('.secret-actions').getBoundingClientRect(); return { beside: a.top < t.bottom && a.bottom > t.top && a.left >= t.right - 1, h: Math.min(...[...r.querySelectorAll('.secret-actions button')].map(b => b.getBoundingClientRect().height)) }; })()`);
    check(actions.beside && actions.h >= 44, `${name} ${theme}: Edit and Delete stand beside the name, big enough to tap`, actions);
    // However long a name is, the question before deleting wraps it, and names the entry by nothing else.
    const long = `Bakery_tax_portal_${"for_every_shop_".repeat(7)}`;
    await ws.rpc("save_secret", { name: "LONG_NAMED", kind: "token", description: long, fields: { value: "test-fixture-long" }, ask: true });
    await m.eval(`__mod('lib/ui.ts').then(u => { u.setSettingsTab(null); u.openSettings('secrets'); })`);
    await m.waitFor(`document.querySelector('.secret-item[data-name="LONG_NAMED"]')`, 8000);
    await m.eval(`document.querySelector('.secret-item[data-name="LONG_NAMED"] .secret-actions [aria-label^="Delete "]').click()`);
    await m.waitFor(`document.querySelector('.modal .dialog-actions')`, 4000);
    await sleep(300);
    const asked = await m.eval(`(() => { const d = document.querySelector('.modal:has(.dialog-actions)'); return { words: d.innerText, wide: [d, ...d.querySelectorAll('*')].filter(e => e.scrollWidth > e.clientWidth + 1 && e.clientWidth).map(e => e.className || e.tagName) }; })()`);
    check(asked.words.includes(long) && !asked.words.includes("LONG_NAMED") && !asked.wide.length, `${name} ${theme}: the question before deleting wraps a very long name`, asked);
    await m.shot(`${SHOTS}/cred-delete-long-${name}-${theme}.png`);
    await m.clickText(".modal .dialog-actions .btn", "Cancel");
    await m.waitFor(`!document.querySelector('.modal .dialog-actions')`, 4000);
    await ws.rpc("delete_secret", { name: "LONG_NAMED" });
    await m.eval(`document.querySelector('.secret-item[data-name="SWITCH_ADMIN"] .secret-actions [aria-label^="Edit "]').click()`);
    await m.waitFor(`document.querySelector('.secret-item.editing form')`, 4000);
    await sleep(400);
    await m.eval(`document.querySelector('.secret-item.editing .access').scrollIntoView({ block: 'center' })`);
    await sleep(200);
    await m.shot(`${SHOTS}/cred-edit-${name}-${theme}.png`);
    const over2 = await m.eval(`(() => { const b = document.querySelector('.settings-body'); return b.scrollWidth - b.clientWidth; })()`);
    check(over2 <= 1, `${name} ${theme}: the editor fits the width`, over2);
    if (w < 560) {
      const modes = await m.eval(`(() => { const r = [...document.querySelectorAll('.secret-item.editing .access-mode')].map(b => b.getBoundingClientRect()); return { n: r.length, stacked: r.length === 2 && r[1].top >= r[0].bottom - 1, h: Math.min(...r.map(x => x.height)) }; })()`);
      check(modes.n === 2 && modes.stacked && modes.h >= 36, `${name} ${theme}: the two choices stack, big enough to tap`, modes);
    }
    check(m.errors.length === 0, `${name} ${theme}: no errors`, m.errors);
    // The bot editor's list on a narrow screen: each name with its switch, nothing wider than the screen.
    if (name !== "phone") {
      await m.eval(`__mod('lib/ui.ts').then(u => { u.setSettingsTab(null); u.openBotEditor(${JSON.stringify(FORGE)}); })`);
      await m.waitFor(`document.querySelector("#bot-passwords")`);
      await m.click("#bot-passwords");
      await m.waitFor(`document.querySelector('.be-creds .be-cred')`, 8000);
      await sleep(500);
      await m.eval(`document.querySelector('.be-creds').scrollIntoView({ block: 'start' })`);
      await sleep(200);
      await m.shot(`${SHOTS}/cred-bot-${name}-${theme}.png`);
      const wide = await m.eval(`[...document.querySelectorAll('.be-cred')].filter(r => { const b = document.querySelector('.be-creds').getBoundingClientRect(); const t = r.querySelector('.toggle').getBoundingClientRect(); return t.right > b.right + 1; }).length`);
      check(wide === 0, `${name} ${theme}: the bot's switches stay on screen`, wide);
    }
    await m.close();
  }
  // The bot’s password list starts folded. A folded list keeps the drafts and warnings.
  await ws.rpc("delete_secret", { name: "HOME_ASSISTANT_TOKEN" });
  const b = await device();
  await b.viewport(1440, 900);
  await signIn(b, "Bot password list");
  const head = "#bot-passwords";
  const count = "#bot-passwords .setting-help";
  const text = (sel) => b.eval(`document.querySelector(${JSON.stringify(sel)})?.innerText.trim()`);
  const expanded = () => b.eval(`document.querySelector('${head}')?.getAttribute('aria-expanded')`);
  const rowOn = (name) => b.eval(`document.querySelector('.be-cred[data-name="${name}"] .toggle')?.getAttribute('aria-checked')`);
  const rowCount = () => b.eval(`document.querySelectorAll('.be-creds .be-cred').length`);
  const openNova = async () => {
    await b.eval(`__mod('lib/ui.ts').then(u => u.openBotEditor('bot_nova01'))`);
    await b.waitFor(`document.querySelector('${count}')?.textContent.includes('available')`);
  };
  const closeBot = async () => {
    await b.eval(`__mod('lib/ui.ts').then(u => u.setBotEditor(null))`);
    await b.waitFor(`!document.querySelector('.bot-editor')`);
  };
  await openNova();
  check(await expanded() === "false" && await rowCount() === 0 && (await text(count)).endsWith("of 3 available"), "three entries start folded with the count");
  await b.click(head);
  check(await rowCount() === 3, "opening the short list shows all three entries");
  await closeBot();

  for (let i = 1; i <= 29; i++) {
    await ws.rpc("save_secret", {
      name: `SAMPLE_KEY_${i}`, kind: "token", description: `Sample key ${i}`,
      fields: { value: `test-fixture-${i}` }, ask: true, ...(i === 29 && { bots: [FORGE] }),
    });
  }
  await openNova();
  check(await expanded() === "false" && await rowCount() === 0, "32 entries start folded, with no switches in the tab order");
  check(await text(count) === "30 of 32 available", "the folded list shows the access count");
  check(!await text(".be-cred-legacy") && !(await text(".be-creds"))?.includes("without asking first"), "the folded list contains only its summary");
  const memory = await text('#bot-work-memory .setting-help');
  const access = await text('#bot-chat-access');
  check(memory?.includes("shared work memory") && access?.includes("Its own chats and channels") && access?.includes("Also my other non-private chats"), "Separate memory and chat access explain their independent effects");
  const h = await b.box(head);
  await b.mouse(h.x + h.w - 32, h.cy);
  check(await expanded() === "true" && await rowCount() === 32, "a click on the empty part of the entire heading opens the list");
  check((await text(".be-cred-legacy"))?.includes("Made before this setting") && (await text(".be-creds"))?.includes("without asking first"), "the open list shows the legacy warning and hints at entries that don't ask first");
  await b.key(" ", "Space", 0, 32);
  check(await expanded() === "false" && await rowCount() === 0, "Space on the focused heading folds the list");
  await b.key("Enter", "Enter", 0, 13);
  check(await expanded() === "true" && await rowCount() === 32, "Enter on the same heading opens it again");

  // The later-passwords switch is a draft even when the current count doesn't move.
  await b.click(".be-cred-later .toggle");
  await b.click(head);
  check(await text(count) === "30 of 32 available · Unsaved", "changing access to future passwords is marked unsaved");
  await b.click(head);
  await b.click(".be-cred-later .toggle");
  await b.click(head);
  check(await text(count) === "30 of 32 available", "undoing the change clears the unsaved hint");

  await b.viewport(344, 882, true, 2);
  const touchHeading = async () => {
    const { cx, cy } = await b.box(head);
    await b.tap(cx, cy);
  };
  await touchHeading();
  check(await expanded() === "true", "a tap on a 344 px screen opens the list");
  await b.click('.be-cred[data-name="GITHUB"] .toggle');
  await touchHeading();
  check(await expanded() === "false" && await text(count) === "29 of 32 available · Unsaved", "folding after an edit shows the draft count and unsaved hint");
  await touchHeading();
  check(await rowOn("GITHUB") === "false", "the edited switch is still off when reopened");
  await b.click('.be-cred[data-name="SWITCH_ADMIN"] .toggle');
  await touchHeading();
  check(await text(count) === "30 of 32 available · Unsaved", "changing two switches is marked unsaved even if the count is back to where it started");
  await b.clickText(".be-actions .btn-primary", "Save");
  await b.waitFor(`!document.querySelector('.bot-editor')`);
  const nova = (await ws.rpc("list_bots")).result.find((x) => x.id === "bot_nova01");
  check(nova?.secrets?.each?.GITHUB === false && (await list()).find((s) => s.name === "SWITCH_ADMIN")?.bots?.includes(nova.id), "Save while folded saves both the open and the bot-only choices");
  await openNova();
  check(await expanded() === "false" && await text(count) === "30 of 32 available" && !(await text(".be-cred-legacy")), "a new editor visit starts folded, with the saved count and no draft or legacy warning");
  await touchHeading();
  check(await rowOn("GITHUB") === "false" && await rowOn("SWITCH_ADMIN") === "true", "the reopened switches show the saved access");
  await closeBot();
  await openNova();
  check(await expanded() === "false", "closing while unfolded does not change the next visit's default");
  check(b.errors.length === 0, "folding the bot's passwords caused no page errors", b.errors);
  await b.close();
  ws.close();
  finish();
});
