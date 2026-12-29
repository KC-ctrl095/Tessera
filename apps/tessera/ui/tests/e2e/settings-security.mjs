// Settings → Privacy & safety and its page What commands can reach (sandbox, folders,
// switches, confirms),
// Settings → Usage pricing (API prices / Subscription, plans, unknown prices)
// and the chat notice for a secret saved from a message. Desktop and phone,
// dark and light.
import { MOCK, SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const REAL = !!process.env.REAL; // against a real throwaway server: no mock-only controls
const KEY = "sk-proj-" + "Q7v2Lm9Xc4Rt8Wn1Bz6Hk3Jd5Fs0Ga2P";

run(async () => {
  if (!REAL) await mock("/__mock/reset");
  const ws = await wsClient("settings script");
  if (REAL) await ws.rpc("complete_setup"); // a fresh server would open its setup on every load
  const sec = async () => (await ws.rpc("get_security")).result;
  const p = await device();
  await p.viewport(1440, 900);
  await signIn(p, "Settings desktop");
  if (REAL) {
    // A fresh server opens its setup; not what this checks.
    await p.eval(`__mod('lib/ui.ts').then(m => m.setSetupOpen(false))`);
    await sleep(400);
  }
  const open = async (tab) => {
    await p.eval(`__mod('lib/ui.ts').then(m => m.openSettings(${JSON.stringify(tab)}))`);
    await sleep(700);
  };
  const dialog = () => p.eval(`document.querySelector('.dialog-body') ? { title: [...document.querySelectorAll('.modal h2')].pop()?.textContent ?? '', body: document.querySelector('.dialog-text')?.textContent ?? '', danger: !!document.querySelector('.dialog-actions .btn-danger') } : null`);
  const answer = async (ok) => {
    await p.click(ok ? ".dialog-actions button[type=submit]" : ".dialog-actions .btn:not([type=submit])");
    await sleep(500);
  };
  const modeOn = () => p.eval(`[...document.querySelectorAll('.sec-mode .perm-card')].find(b => b.getAttribute('aria-checked') === 'true')?.querySelector('.perm-label').textContent`);
  const toggle = (title) =>
    title === "Keep passwords and keys out of chats"
      ? `document.querySelector('#keep-out .toggle')`
      : `[...document.querySelectorAll('.sec .setting-row')].find(r => r.querySelector('.setting-title')?.textContent === ${JSON.stringify(title)})?.querySelector('.toggle')`;
  /** Privacy & safety's More protections, opened. */
  const openMore = async () => {
    await p.waitFor(`document.querySelector('.sec-safety .advanced-block .disclosure')`, 8000);
    if ((await p.eval(`document.querySelector('.sec-safety .advanced-block .disclosure').getAttribute('aria-expanded')`)) !== "true") await p.click(".sec-safety .advanced-block .disclosure");
    await sleep(300);
  };
  const clickToggle = async (title) => {
    const b = await p.eval(`(() => { const t = ${toggle(title)}; t.scrollIntoView({ block: 'center' }); const r = t.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    await p.mouse(b[0], b[1]);
    await sleep(400);
  };

  // ── Privacy & safety ──
  await open("security");
  await p.waitFor(`document.querySelector('.sec .sec-list')`, 8000);
  const nav = await p.eval(`[...document.querySelectorAll('.settings-tab')].map(t => t.textContent.trim())`);
  check(nav.includes("Privacy & safety") && !nav.includes("Security") && !nav.includes("Passwords & keys"), "the old name lands on Privacy & safety; Passwords & keys is a page of it, not a section", nav);
  const s0 = await sec();
  check(s0.sandbox === "auto" && s0.ask_outside && s0.redact_patterns && s0.save_secrets_from_chat && s0.folders.length === 0, "secure defaults on the server", s0);
  // One list, each thing once, where it stands in a line of its own.
  const rows = await p.eval(`[...document.querySelectorAll('.sec-list .setting-title')].map(e => e.textContent)`);
  check(JSON.stringify(rows) === JSON.stringify(["Passwords & keys", "What commands can reach", "Can chats ask your bots for help?"]), "one list: two pages one step deeper, and whether chats may ask the bots", rows);
  const where = await p.eval(`[...document.querySelectorAll('.sec-list .page-row .setting-help')].map(e => e.textContent)`);
  check(where.length === 2 && /^\d+ saved · kept out of chats$/.test(where[0]) && where[1] === "Sandbox on", "…each page says where it stands", where);
  const said = await p.eval(`(() => { const t = document.querySelector('.settings-body').innerText; return { words: t.split(/\\s+/).length, twice: ['Passwords & keys', 'What commands can reach', 'This server', 'Encrypted'].filter((x) => t.split(x).length > 2), jargon: /namespaces|Landlock|private process view|eligible chats/i.exec(t)?.[0] ?? null }; })()`);
  check(!said.twice.length && !said.jargon && said.words < 130, "nothing on it twice, and no words of the trade", said);
  check(!(await p.eval(`!!document.querySelector('.sec .cred-saving, .sec .cred-machines, .sec #keep-out')`)), "no second copy of the saving choice or the machines choice (they live on Passwords & keys)");
  await openMore();
  const encrypted = await p.eval(`document.querySelector('#sec-e2ee')?.innerText.split('\\n').map(x => x.trim()).filter(Boolean)`);
  check(encrypted?.[0] === "Encrypted connections" && encrypted.at(-1) === "Required" && !(await p.eval(`!!document.querySelector('#sec-e2ee button:not(.setting-disclose), #sec-e2ee input')`)), "encryption is a fact, and looks like one", encrypted);
  await p.click(`.sec-safety .setting-disclose[aria-label="Details: Always out of reach of commands"]`);
  const protectedList = await p.eval(`[...document.querySelectorAll('.sec-protected li')].map(l => l.textContent)`);
  check(protectedList.length > 0 && protectedList.length === s0.protected.length, "what stays out of reach is listed, behind its Details", protectedList);
  // The security guide opens in place (built into the server, no website needed).
  await p.eval(`[...document.querySelectorAll('.sec-doc button')].find(b => /How the sandbox and passwords work/.test(b.textContent)).click()`);
  await p.waitFor(`(document.querySelector('.guide-modal .guide-body')?.textContent.length ?? 0) > 500`, 6000).catch(() => {});
  const guide = await p.eval(`(() => { const m = document.querySelector('.guide-modal'); return m && { title: m.querySelector('.modal-title, h2, header')?.textContent ?? '', text: m.querySelector('.guide-body')?.textContent ?? '' }; })()`);
  check(!!guide && /sandbox/i.test(guide.text) && guide.text.length > 500, "the guide opens in place with its text", guide && { title: guide.title, len: guide.text.length });
  await p.key("Escape");
  await sleep(250);
  check(!(await p.eval(`!!document.querySelector('.guide-modal')`)), "Escape closes the guide");
  await p.shot(`${SHOTS}/as-safety-desk-dark.png`);

  // ── What commands can reach ──
  await p.clickText(".sec-list .page-row", "What commands can reach");
  await p.waitFor(`document.querySelector('.sec .sec-mode')`, 8000);
  check((await modeOn()) === "Automatic", "Automatic is the chosen sandbox mode");
  const status = await p.eval(`({ tone: document.querySelector('.sec-mode').dataset.tone, title: document.querySelector('.sec-mode .setting-title').textContent, says: document.querySelector('.sec-mode [role=status]').textContent })`);
  if (!REAL) check(status.tone === "ok" && status.title === "Commands run in a sandbox" && /can't reach Tessera's keys, logins or chats/.test(status.says), "a complete sandbox reads as good news, in plain words", status);
  else check(!!status.title, "the sandbox status is shown", status);
  check(!(await p.eval(`!!document.querySelector('.sec-hint')`)) || REAL, "no hint when nothing is missing");
  check(await p.eval(`!!document.querySelector('#set-terminal .term-settings, #set-terminal .card, #set-terminal')`), "…and the terminal on this server is on the same page");
  await p.shot(`${SHOTS}/as-security-desk-dark.png`);

  // sandbox off: a clear confirm; Cancel keeps it on
  await p.clickText(".sec-mode .perm-label", "Off");
  await sleep(300);
  let d = await dialog();
  check(!!d && d.danger && /keys/.test(d.body), "turning the sandbox off asks first, plainly, as a dangerous choice", d);
  await p.shot(`${SHOTS}/as-security-confirm-off.png`);
  await answer(false);
  check((await sec()).sandbox === "auto" && (await modeOn()) === "Automatic", "Cancel: the sandbox stays on");
  await p.clickText(".sec-mode .perm-label", "Off");
  await sleep(300);
  await answer(true);
  check((await sec()).sandbox === "off" && (await modeOn()) === "Off", "confirmed: the server has it off");
  check((await p.eval(`document.querySelector('.sec-mode').dataset.tone`)) === "bad" && /off/.test(await p.eval(`document.querySelector('.sec-mode .setting-title').textContent`)), "the status says the sandbox is off, in red");
  await p.clickText(".sec-mode .perm-label", "Automatic");
  await sleep(500);
  check(!(await dialog()) && (await sec()).sandbox === "auto", "turning it back on doesn't ask");

  // a kernel that only supports part of it: the hint, and strict asks
  if (!REAL) {
    await ws.rpc("mock_security", { status: "partial (namespaces only: no Landlock on this kernel)", complete: false, hint: "Ubuntu 22.04: install the newer kernel with `sudo apt install linux-generic-hwe-22.04`, then reboot." });
    await p.eval(`__mod('lib/ui.ts').then(m => m.setSettingsTab('secrets'))`);
    await sleep(300);
    await open("commands");
    await p.waitFor(`document.querySelector('.sec .sec-mode')`);
    const hint = await p.eval(`(() => { const h = document.querySelector('.sec-hint'); return h && { text: h.textContent, code: h.querySelector('code')?.textContent, copy: !!h.querySelector('[aria-label="Copy command"]') }; })()`);
    check(!!hint && hint.code === "sudo apt install linux-generic-hwe-22.04" && hint.copy, "partial sandbox: the hint shows the command, ready to copy", hint);
    check((await p.eval(`document.querySelector('.sec-mode').dataset.tone`)) === "warn", "a partial sandbox is a warning, not an error");
    check(/Every command asks first/.test(await p.eval(`document.querySelector('.sec-mode').textContent`)), "Automatic explains the approval fallback on incomplete systems");
    await p.shot(`${SHOTS}/as-security-partial-desk-dark.png`);
    await p.clickText(".sec-mode .perm-label", "Strict");
    await sleep(300);
    d = await dialog();
    check(!!d && !d.danger && /won't be able to run commands/.test(d.body), "strict on a partial sandbox warns that commands would stop", d);
    await answer(false);
    check((await sec()).sandbox === "auto", "…and nothing changes on Cancel");
    await ws.rpc("mock_security", { status: "unavailable (this system cannot create namespaces)", complete: false, hint: null });
    await open("commands");
    await p.eval(`__mod('components/settings/securityState.ts').then(m => m.loadSecurity())`);
    await p.waitFor(`document.querySelector('.sec-mode').textContent.includes('Every command asks first')`);
    check(/Every command asks first, even in chats set to YOLO\./.test(await p.eval(`document.querySelector('.sec-mode').textContent`)), "unavailable sandbox explains the effective cap in its one settings page");
    for (const [width, height, label] of [[1440, 900, 'desktop'], [344, 760, 'cover'], [884, 1104, 'fold']]) {
      await p.viewport(width, height);
      for (const theme of ['dark', 'light']) {
        await p.theme(theme);
        await sleep(250);
        check(await p.eval(`document.querySelector('.settings-body').scrollWidth <= document.querySelector('.settings-body').clientWidth + 1`), `${label} ${theme}: fallback wording fits without side scrolling`);
        await p.shot(`${SHOTS}/sandbox-fallback-${label}-${theme}.png`);
      }
    }
    await p.viewport(1440, 900);
    await p.theme('dark');
    await ws.rpc("mock_security", { status: "on (namespaces + Landlock)", complete: true, hint: null });
    await p.eval(`__mod('components/settings/securityState.ts').then(m => m.loadSecurity())`);
  }

  // folders: add through the folder picker, switch to read only, remove
  await p.click("#extra-server-folders .btn");
  await p.waitFor(`document.querySelector('.dirb-path input')`);
  const home = await p.eval(`__mod('lib/store.ts').then(m => m.state.server.home)`);
  const target = REAL ? process.env.FOLDER : `${home}/projects/website`;
  await p.eval(`(() => { const i = document.querySelector('.dirb-path input'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, ${JSON.stringify(target)}); i.dispatchEvent(new Event('input', { bubbles: true })); i.form.requestSubmit(); })()`);
  await sleep(700);
  await p.clickText(".dirb-foot .btn-primary", "Use this folder");
  await sleep(700);
  let s1 = await sec();
  check(s1.folders.length === 1 && s1.folders[0].path === target && s1.folders[0].write === false, "a chosen folder is added to read only", s1.folders);
  const row = await p.eval(`[...document.querySelectorAll('.sec-folder:not(.fixed)')].map(r => ({ path: r.querySelector('.sec-folder-path').textContent, on: r.querySelector('[aria-checked="true"]')?.textContent }))`);
  check(row.length === 1 && row[0].on === "Read only" && (row[0].path.startsWith("~/") || REAL), "it shows with ~ for home and its access", row);
  for (const [words, write] of [["Read & write", true], ["Read only", false]]) {
    await p.clickText(".sec-folder:not(.fixed) .segmented button", words);
    await sleep(500);
    s1 = await sec();
    check(s1.folders[0].write === write, `${words} is saved`, s1.folders);
  }
  // changing the whole home folder deserves a second look
  await p.click("#extra-server-folders .btn");
  await p.waitFor(`document.querySelector('.dirb-path input')`);
  await p.eval(`(() => { const i = document.querySelector('.dirb-path input'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, ${JSON.stringify(home)}); i.dispatchEvent(new Event('input', { bubbles: true })); i.form.requestSubmit(); })()`);
  await sleep(600);
  await p.clickText(".dirb-foot .btn-primary", "Use this folder");
  await sleep(700);
  check(!(await dialog()) && (await sec()).folders.at(-1)?.write === false, "the whole home folder is added to read only", (await sec()).folders);
  await p.eval(`[...[...document.querySelectorAll('.sec-folder:not(.fixed)')].at(-1).querySelectorAll('.segmented button')].find((b) => b.textContent === 'Read & write').click()`);
  await sleep(500);
  d = await dialog();
  check(!!d && d.danger, "letting the agent change the whole home folder asks first", d);
  await answer(false);
  check((await sec()).folders.every((f) => !f.write), "…Cancel leaves it as it was");
  await p.shot(`${SHOTS}/as-security-folders-desk-dark.png`);
  await p.eval(`[...document.querySelectorAll('.sec-folder:not(.fixed) .icon-btn')].at(-1).click()`);
  await sleep(500);
  await p.click(".sec-folder:not(.fixed) .icon-btn");
  await sleep(500);
  check((await sec()).folders.length === 0 && !(await p.eval(`!!document.querySelector('.sec-folder:not(.fixed)')`)), "a folder can be removed");

  // switches: off asks, on doesn't (one under More protections, one for passwords in chats and in results alike)
  for (const [title, keys, where] of [["Ask before writing elsewhere?", ["ask_outside"], "safety"], ["Keep passwords and keys out of chats", ["save_secrets_from_chat", "redact_patterns"], "secrets"]]) {
    const key = keys.join(" and "), now = async (on) => { const s = await sec(); return keys.every((k) => s[k] === on); };
    await open(where);
    if (where === "safety") await openMore();
    else await p.waitFor(`document.querySelector('#keep-out .toggle')`, 8000);
    await clickToggle(title);
    d = await dialog();
    check(!!d && d.danger, `${key}: turning it off asks first`, d);
    await answer(false);
    check(await now(true), `${key}: Cancel keeps it on`);
    await clickToggle(title);
    await answer(true);
    check((await now(false)) && (await p.eval(`${toggle(title)}.getAttribute('aria-checked')`)) === "false", `${key}: confirmed, it's off`);
    await clickToggle(title);
    check(!(await dialog()) && (await now(true)), `${key}: back on without a question`);
  }
  await open("commands");
  await p.waitFor(`document.querySelector('.sec .sec-mode')`, 8000);
  {
    // the server refuses Tessera's own folders; the UI says why
    await p.click("#extra-server-folders .btn");
    await p.waitFor(`document.querySelector('.dirb-path input')`);
    await p.eval(`(() => { const i = document.querySelector('.dirb-path input'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, ${JSON.stringify(s0.protected.find((x) => /\.config\/tessera$/.test(x)) ?? s0.protected[0])}); i.dispatchEvent(new Event('input', { bubbles: true })); i.form.requestSubmit(); })()`);
    await sleep(600);
    await p.clickText(".dirb-foot .btn-primary", "Use this folder");
    await sleep(700);
    const toastText = await p.eval(`[...document.querySelectorAll('.toast')].map(t => t.textContent).join(' | ')`);
    check(/Tessera's own data/.test(toastText) && (await sec()).folders.length === 0, "a folder the server refuses: its reason is shown, nothing is added", toastText);
    await p.eval(`__mod('lib/ui.ts').then(m => { m.toasts().forEach(t => m.dismissToast(t.id)); m.setDirBrowser(null); })`);
    // the whole disk: said once, in words for the person who picked it, with what they can do instead
    await p.click("#extra-server-folders .btn");
    await p.waitFor(`document.querySelector('.dirb-path input')`);
    await p.eval(`(() => { const i = document.querySelector('.dirb-path input'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, '/'); i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await p.clickText(".dirb-foot .btn-primary", "Use this folder");
    await p.waitFor(`document.querySelector('.toast')`, 4000).catch(() => {});
    const said = await p.eval(`[...document.querySelectorAll('.toast, .settings-body [role=alert]')].map(t => t.innerText)`);
    check(said.length === 1 && /^Couldn't save\nThe whole disk can't be added\. Pick a folder, or /.test(said[0]) && (await sec()).folders.length === 0, "the whole disk is refused with one message that says what to do instead", said);
    await p.shot(`${SHOTS}/as-security-whole-disk.png`);
    await p.eval(`__mod('lib/ui.ts').then(m => { m.toasts().forEach(t => m.dismissToast(t.id)); m.setDirBrowser(null); })`);
  }
  check(p.errors.length === 0, "security: no errors in the page", p.errors);

  // ── Usage pricing ──
  for (const s0 of (await ws.rpc("get_usage", { from: Date.now() - 30 * 864e5 })).result.subscriptions ?? []) await ws.rpc("set_subscription", { provider: s0.provider });
  await p.eval(`localStorage.removeItem('tessera.usage.pricing')`);
  await open("usage");
  await p.waitFor(`document.querySelector('.usage .kpi')`, 8000);
  await sleep(300);
  const from = await p.eval(`(() => { const d = new Date(); d.setHours(0,0,0,0); d.setDate(d.getDate() - 29); return d.getTime(); })()`);
  let rep = (await ws.rpc("get_usage", { from })).result;
  const kpi = () => p.eval(`(() => { const k = [...document.querySelectorAll('.usage .kpi')].pop(); return { label: k.querySelector('.kpi-label').textContent, value: k.querySelector('.kpi-value').textContent, sub: k.querySelector('.kpi-sub')?.textContent ?? '' }; })()`);
  const usd = (v) => (v <= 0 ? "$0" : v < 0.01 ? "<$0.01" : v >= 100 ? `$${Math.round(v)}` : `$${v.toFixed(2)}`);
  check(Array.isArray(rep.subscriptions) && "unpriced" in rep, "the server reports subscriptions and unpriced models", Object.keys(rep));
  let k = await kpi();
  check(await p.eval(`!!document.querySelector('.usage-prices-bar .usage-pricing')`), "a toggle: API prices / Subscription");
  check(k.label === "At API prices" && k.value === usd(rep.total.api_cost_usd ?? 0), "API prices: the total at pay-per-token prices, subscriptions included", { k, api: rep.total.api_cost_usd, billed: rep.total.cost_usd });
  const subModel = rep.by_model.find((m) => rep.subscriptions.some((s) => s.provider === m.provider));
  // The table names an account as Models does, never by the id it has inside.
  const account = (id) => p.eval(`__mod('lib/store.ts').then(m => m.state.providers.find(x => x.id === ${JSON.stringify(id)})?.name ?? null)`);
  if (subModel) {
    const cell = await p.eval(`[...document.querySelectorAll('.usage-table tbody tr')].find(r => r.querySelector('.usage-model-provider')?.textContent === ${JSON.stringify(await account(subModel.provider))})?.lastElementChild.textContent`);
    check(subModel.totals.api_cost_usd != null && cell === usd(subModel.totals.api_cost_usd), "a subscription model shows what it would cost per token", { cell, api: subModel.totals.api_cost_usd });
  }
  check((await p.eval(`[...document.querySelectorAll('.usage-table thead th')].pop().textContent`)) === "API price", "the column says API price");
  const unpricedText = await p.eval(`document.querySelector('.usage-unpriced')?.textContent ?? ''`);
  if (rep.unpriced.length) {
    const names = await p.eval(`__mod('lib/store.ts').then(m => ${JSON.stringify(rep.unpriced)}.map(r => m.modelLabel({ provider: r.split('/')[0], model: r.split('/').slice(1).join('/') })))`);
    check(/No price known/.test(unpricedText) && names.every((n) => unpricedText.includes(n)), "models without a price are named", { unpricedText, names });
  }
  await p.shot(`${SHOTS}/as-usage-api-desk-dark.png`);

  // A price for a model Tessera has none for, typed and then explicitly set to zero.
  if (rep.unpriced.length) {
    const target = rep.unpriced[0];
    const [prov, ...rest] = target.split("/");
    const label = await p.eval(`__mod('lib/store.ts').then(m => m.modelLabel({ provider: ${JSON.stringify(prov)}, model: ${JSON.stringify(rest.join("/"))} }))`);
    const cellOf = () => p.eval(`[...document.querySelectorAll('.usage-table tbody tr')].find(r => r.querySelector('.usage-model-name')?.textContent.trim() === ${JSON.stringify(label)})?.lastElementChild.textContent`);
    check((await cellOf()) === "Unknown", "no cloud price shows Unknown, not $0");
    await p.clickText(".usage-unpriced .link-btn", "Edit unlisted prices");
    await p.waitFor(`document.querySelector('.usage-price')`, 3000).catch(async () => {
      await p.shot(`${SHOTS}/as-debug-prices.png`);
      await p.clickText(".usage-unpriced .link-btn", "Edit unlisted prices");
    });
    await sleep(300);
    check((await p.eval(`document.querySelectorAll('.usage-price').length`)) === rep.unpriced.length && (await p.eval(`document.querySelectorAll('.usage-price:first-child input').length`)) === 2, "a row per unknown model, with input and output prices");
    await p.shot(`${SHOTS}/as-usage-prices-desk-dark.png`);
    await p.click(".usage-price:first-child input");
    await p.type("abc");
    await p.click(".usage-price:first-child .btn:not(.btn-ghost)");
    await sleep(300);
    check(/Enter both prices/.test(await p.eval(`document.querySelector('.usage-price .form-error')?.textContent ?? ''`)), "a price that isn't a number is explained, not sent");
    await p.eval(`document.querySelectorAll('.usage-price:first-child input').forEach((i, n) => { const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, n ? '0.6' : '0.15'); i.dispatchEvent(new Event('input', { bubbles: true })); })`);
    await p.click(".usage-price:first-child .btn:not(.btn-ghost)");
    await sleep(1000);
    rep = (await ws.rpc("get_usage", { from })).result;
    const priced = rep.by_model.find((m) => `${m.provider}/${m.model}` === target);
    check(!rep.unpriced.includes(target) && priced?.price?.input === 0.15 && priced?.price?.output === 0.6 && priced?.price_source === "custom", "a typed price is saved as the user's own", priced);
    check(/^\$|^<\$/.test((await cellOf()) ?? ""), "…and the model has a cost now", await cellOf());
    check(await p.eval(`(() => { const e = document.querySelector('.usage-unpriced'); return !e.textContent.includes('No price known') && e.textContent.includes('You set prices for models without a price editor in Models.') && e.querySelector('.usage-price .btn-ghost').textContent.trim() === 'Back to automatic'; })()`), "nothing unknown left, only the saved override and its reset action remain");
    // Clear the typed price, then choose Count as $0.
    await p.clickText(".usage-price:first-child .btn-ghost", "Back to automatic");
    await p.waitFor(`document.querySelector('.usage-price:first-child .btn-ghost')?.textContent.trim() === 'Count as $0'`);
    check((await cellOf()) === "Unknown", "clearing the override restores the unknown cloud price");
    await p.clickText(".usage-price:first-child .btn-ghost", "Count as $0");
    await sleep(1000);
    rep = (await ws.rpc("get_usage", { from })).result;
    check(!rep.unpriced.includes(target) && (await cellOf()) === "$0", "Count as $0 saves a zero price", { cell: await cellOf(), unpriced: rep.unpriced });
    await ws.rpc("set_model_price", { provider: prov, model: rest.join("/") });
    await p.click(".usage-bar .icon-btn");
    await sleep(800);
  }
  const local = rep.by_model.find((m) => m.billing === "local");
  if (local) {
    const cell = await p.eval(`[...document.querySelectorAll('.usage-table tbody tr')].find(r => r.querySelector('.usage-model-provider')?.textContent === ${JSON.stringify(await account(local.provider))})?.lastElementChild.textContent`);
    check(cell === "Free" || local.totals.cost_usd != null, "a local model nobody priced is Free", cell);
  }

  // Subscription view
  await p.clickText(".usage-pricing button", "Subscription");
  await sleep(400);
  rep = (await ws.rpc("get_usage", { from })).result;
  k = await kpi();
  check(k.label === "Estimated total" && k.value === usd(rep.total.cost_usd ?? 0) && k.sub === "Some plan prices unknown", "Subscription: estimated total; no plan yet, so only per-token billing", k);
  check((await p.eval(`[...document.querySelectorAll('.usage-table thead th')].pop().textContent`)) === "Billed", "the column says Billed");
  if (subModel) {
    const cell = await p.eval(`[...document.querySelectorAll('.usage-table tbody tr')].find(r => r.querySelector('.usage-model-provider')?.textContent === ${JSON.stringify(await account(subModel.provider))})?.lastElementChild.textContent`);
    check(cell === "In plan", "a subscription model is in the plan, not billed per token", cell);
  }
  const subs = await p.eval(`[...document.querySelectorAll('.usage-sub')].map(c => ({ title: c.querySelector('.setting-title').textContent, edit: c.querySelector('.usage-sub-head button')?.textContent.trim(), price: c.querySelector('.usage-sub-head .setting-help')?.textContent, presets: c.querySelectorAll('.usage-plan').length }))`);
  check(subs.length === rep.subscriptions.length && subs.every((s, i) => s.title === rep.subscriptions[i].label && s.edit === "Edit estimate" && s.price.endsWith("price unknown") && !s.presets), "each subscription offers its own estimate and no guessed price list", subs);
  const enterPlan = async (plan, price) => {
    await p.clickText(".usage-sub .btn", "Edit estimate");
    await p.waitFor(`document.querySelector('.usage-plan-form')`);
    await p.eval(`document.querySelectorAll('.usage-plan-form input').forEach((input, i) => { input.value = ${JSON.stringify([plan, price])}[i]; input.dispatchEvent(new Event('input', { bubbles: true })); })`);
    await p.click(".usage-plan-form button[type=submit]");
  };
  await p.shot(`${SHOTS}/as-usage-sub-noplan-desk-dark.png`);
  if (rep.subscriptions.length) {
    await enterPlan("Plus", "20");
    await sleep(900);
    rep = (await ws.rpc("get_usage", { from })).result;
    const sub = rep.subscriptions[0];
    check(sub.plan === "Plus" && sub.monthly_usd === 20, "entering Plus saves plan and price on the server", sub);
    const use = sub.api_cost_usd ?? 0;
    const cmp = await p.eval(`[...document.querySelectorAll('.usage-compare-row')].map(r => [r.querySelector('.usage-compare-label').textContent, r.querySelector('.usage-compare-value').textContent])`);
    check(cmp.length === 2 && cmp[0][1] === usd(sub.period_usd) && cmp[1][1] === usd(use), "the plan's share of the period against the same use per token (the server's numbers)", { cmp, sub });
    const verdict = await p.eval(`document.querySelector('.usage-verdict').textContent`);
    check(use > sub.period_usd ? /Estimated savings:/.test(verdict) && verdict.includes(usd(use - sub.period_usd)) : /less/.test(verdict), "the verdict: what the plan saved (or didn't)", verdict);
    k = await kpi();
    check(k.label === "Estimated total" && k.value === usd(sub.period_usd + (rep.total.cost_usd ?? 0)) && k.sub === "Known prices only", "Estimated total = the plan + per-token billing", k);
    await p.shot(`${SHOTS}/as-usage-sub-plan-desk-dark.png`);
    // 7 days: the plan is spread over the days
    await p.clickText(".usage-ranges button", "1W");
    await sleep(800);
    const cmp7 = await p.eval(`document.querySelector('.usage-compare-row .usage-compare-value')?.textContent`);
    const rep7 = (await ws.rpc("get_usage", { from: await p.eval(`(() => { const d = new Date(); d.setHours(0,0,0,0); d.setDate(d.getDate() - 6); return d.getTime(); })()`) })).result;
    check(cmp7 === usd(rep7.subscriptions[0].period_usd) && rep7.subscriptions[0].period_usd < 20 * 7.5 / 30.44, "7 days: a week's share of the plan", { cmp7, period: rep7.subscriptions[0].period_usd });
    await p.clickText(".usage-ranges button", "All");
    await sleep(800);
    const cmpAll = await p.eval(`document.querySelector('.usage-compare-row .usage-compare-value')?.textContent`);
    const repAll = (await ws.rpc("get_usage", { from: 0 })).result;
    const firstDay = repAll.by_day[0]?.day;
    const expectAll = await p.eval(`(() => { const [y, m, d] = ${JSON.stringify(firstDay)}.split('-').map(Number); return 20 * (Date.now() - new Date(y, m - 1, d).getTime()) / (30.44 * 864e5); })()`);
    check(cmpAll === usd(expectAll), "All: the plan since the first request (not since 1970)", { cmpAll, expectAll, server: repAll.subscriptions[0].period_usd });
    await p.clickText(".usage-ranges button", "1M");
    await sleep(800);
    // a plan of one's own
    await enterPlan("Team", "$25");
    await sleep(900);
    rep = (await ws.rpc("get_usage", { from })).result;
    check(rep.subscriptions[0].plan === "Team" && rep.subscriptions[0].monthly_usd === 25, "a plan of one's own, with its price", rep.subscriptions[0]);
    check(/Team · \$25\/month/.test(await p.eval(`document.querySelector('.usage-sub .setting-help').textContent`)), "…shown under the subscription's name");
    // the view is remembered on this device
    await p.reload(1500);
    await p.waitFor(`document.querySelector('.app')`, 8000);
    await open("usage");
    await p.waitFor(`document.querySelector('.usage .kpi')`, 8000);
    check((await p.eval(`document.querySelector('.usage-pricing [aria-checked="true"]').textContent`)) === "Subscription", "the chosen view is remembered");
    await p.clickText(".usage-sub .btn", "Edit estimate");
    await sleep(200);
    await p.clickText(".usage-plan-clear", "Clear estimate");
    await sleep(900);
    rep = (await ws.rpc("get_usage", { from })).result;
    check(rep.subscriptions[0].monthly_usd == null && rep.subscriptions[0].plan == null && await p.eval(`document.querySelector('.usage-sub-head .setting-help').textContent === 'Monthly price unknown' && document.querySelector('.usage-sub-head button').textContent.trim() === 'Edit estimate'`), "Clear estimate returns to an unknown plan price", rep.subscriptions[0]);
  }
  // Claude Code (the user's own, signed in by itself): its provider card and its plan
  if (!REAL) {
    await fetch(MOCK + "/__mock/claude-code?state=signed_out", { method: "POST" });
    await sleep(500);
    await open("providers");
    await p.waitFor(`[...document.querySelectorAll('.provider')].some(c => c.querySelector('.provider-name')?.textContent === 'Claude (your subscription)')`, 8000);
    await sleep(500);
    const card = () => p.eval(`(() => { const c = [...document.querySelectorAll('.provider')].find(c => c.querySelector('.provider-name')?.textContent === 'Claude (your subscription)'); return { signIn: [...c.querySelectorAll('button')].some(b => b.textContent.trim() === 'Sign in'), hint: c.querySelector('.provider-hint')?.textContent ?? null, check: [...c.querySelectorAll('button')].some(b => b.textContent.includes('Check again')), pill: c.querySelector('.auth-pill').textContent }; })()`);
    let cc = await card();
    check(cc.signIn && cc.pill.trim() === "Not signed in" && cc.hint === null && !cc.check, "Claude Code: its card signs in right there (`signin-claude` follows it), with no command to type and nothing to check again", cc);
    await p.shot(`${SHOTS}/as-providers-claude-code-desk-dark.png`);
    await fetch(MOCK + "/__mock/claude-code?state=ready", { method: "POST" });
    // The server says so by itself (providers_changed), which can take the button away first; else Check again asks.
    await p.eval(`[...document.querySelectorAll('.provider button')].find((b) => b.textContent.includes('Check again'))?.click()`);
    await p.waitFor(`[...document.querySelectorAll('.provider')].some((c) => c.querySelector('.provider-name')?.textContent === 'Claude (your subscription)' && /Signed in/.test(c.querySelector('.auth-pill')?.textContent ?? ''))`, 6000).catch(() => {});
    await sleep(300);
    cc = await card();
    check(!cc.signIn && cc.hint === null && /Signed in/.test(cc.pill), "…once signed in there: no hint, no button, signed in", cc);
    await open("usage");
    await p.waitFor(`document.querySelector('.usage .kpi')`, 8000);
    await sleep(500);
    const claude = await p.eval(`(() => { const c = [...document.querySelectorAll('.usage-sub')].find(c => /Claude/.test(c.querySelector('.setting-title').textContent)); return c && { edit: c.querySelector('.usage-sub-head button')?.textContent.trim(), presets: c.querySelectorAll('.usage-plan').length }; })()`);
    check(claude?.edit === "Edit estimate" && claude.presets === 0, "Claude Code has its own estimate instead of hardcoded plan names and prices", claude);
    await p.shot(`${SHOTS}/as-usage-sub-claude-desk-dark.png`);
    await fetch(MOCK + "/__mock/claude-code?state=missing", { method: "POST" });
  }
  check(p.errors.length === 0, "usage: no errors in the page", p.errors);
  // Usage is a section of its own: no crumb, and Escape closes Settings.
  check((await p.eval(`document.querySelector('.settings-head h3')?.textContent`)) === "Usage" && !(await p.eval(`!!document.querySelector('.settings-crumb')`)), "Usage is a section of its own");
  await p.key("Escape", "Escape", 0, 27);
  await sleep(300);
  check(!(await p.eval(`!!document.querySelector('.settings-layout')`)), "…and Escape closes Settings");

  // ── a secret typed into a chat ──
  const ses = (await ws.rpc("create_session", { title: "Key check", cwd: process.env.FOLDER ?? null, model: null })).result;
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession(${JSON.stringify(ses.id)}))`);
  await sleep(800);
  // typed into the composer like a person would, then Enter
  await p.eval(`document.querySelector('.pane.focused .composer textarea').focus()`);
  await p.type(`use my OpenAI key ${KEY} for the script`);
  await sleep(500); // drafts are kept for 400 ms after typing
  const draftBefore = await p.eval(`localStorage.getItem('tessera.drafts.v2') ?? ''`);
  await p.key("Enter", "Enter", 0, 13);
  await p.waitFor(`document.querySelector('.pane.focused .msg-user[data-seq] .secret-mark')`, 8000).catch(() => {});
  await sleep(900);
  const notice = await p.eval(`(() => { const m = document.querySelector('.pane.focused .secret-mark'); return m && { label: m.innerText, lines: [...document.querySelectorAll('.pane.focused .secret-saved')].filter(l => l.offsetHeight).length }; })()`);
  check(notice?.label === "OpenAI API key, saved" && !notice.lines, "a mark in its place says what it was and that it is saved, and no second line does", notice);
  const bubbles = await p.eval(`[...document.querySelectorAll('.pane.focused .msg-user .bubble-text')].map(b => b.textContent)`);
  const expected = `use my OpenAI key ${notice?.label} for the script`;
  check(!!notice?.label && bubbles.length === 1 && bubbles[0] === expected && !bubbles[0].includes(KEY), "the message keeps only what it is, with no second bubble", { count: bubbles.length });
  check(!(await p.eval(`document.body.innerText.includes(${JSON.stringify(KEY)}) || document.body.innerHTML.includes(${JSON.stringify(KEY)})`)), "the key is nowhere on the page");
  await sleep(500);
  check(draftBefore.includes(KEY) && !(await p.eval(`['tessera.drafts', 'tessera.drafts.v2'].some(k => (localStorage.getItem(k) ?? '').includes(${JSON.stringify(KEY)}))`)), "the unsent draft held it; once sent, this device keeps no copy");
  const stored = (await ws.rpc("get_session", { session_id: ses.id })).result;
  check(!JSON.stringify(stored).includes(KEY), "the server's copy of the chat doesn't have it either");
  await p.shot(`${SHOTS}/as-secret-notice-desk-dark.png`);
  await p.click(".pane.focused .secret-mark");
  await p.waitFor(`document.querySelector('.menu-pop .menu-item')`);
  const variable = /\$[A-Z_]+[A-Z0-9_]*/.exec(await p.eval(`document.querySelector('.menu-pop').innerText`))?.[0];
  check(/^\$OPENAI_API_KEY/.test(variable ?? "") && JSON.stringify(stored).includes(variable), "pressed, it says which name the agent has instead", variable);
  await p.clickText(".menu-pop .menu-item", "Passwords & keys");
  await p.waitFor(`document.querySelector('.secret-item')`, 8000).catch(() => {});
  await sleep(300);
  // Its $NAME stands behind the title: opened as a person would.
  await p.eval(`document.querySelector('.secret-item[data-name=${JSON.stringify((variable ?? "").slice(1))}] [aria-expanded=false]')?.click()`);
  await sleep(300);
  const listed = await p.eval(`[...document.querySelectorAll('.secret-item .var-chip')].map(c => c.textContent)`);
  if (!listed.length) {
    await p.shot(`${SHOTS}/as-debug-manage.png`);
    console.log(await p.eval(`({ tab: document.querySelector('.settings-tab.active')?.textContent, body: document.querySelector('.settings-body')?.textContent.slice(0, 200), modal: !!document.querySelector('.settings') })`));
  }
  check((await p.eval(`document.querySelector('.settings-head h3')?.textContent.trim()`)) === "Passwords & keys" && listed.includes(variable), "and leads to Passwords & keys, where it is listed", listed);
  await p.key("Escape", "Escape", 0, 27);
  await sleep(300);
  if (!REAL) {
    // a login only the agent recognises: saved by its tool, then gone from what is shown
    const ses2 = (await ws.rpc("create_session", { title: "Login check" })).result;
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession(${JSON.stringify(ses2.id)}))`);
    await sleep(700);
    await ws.rpc("send", { session_id: ses2.id, content: [{ type: "text", text: "for the library site my login is ann / correct-horse-battery" }], delivery: "auto" });
    await sleep(900);
    check(await p.eval(`[...document.querySelectorAll('.msg-user .bubble-text')].some(b => b.textContent.includes('correct-horse-battery'))`), "(before) the login is in the message as typed");
    await ws.rpc("mock_secret_notice", { session_id: ses2.id });
    await sleep(700);
    const agent = await p.eval(`(() => { const n = [...document.querySelectorAll('.secret-saved')].pop(); return { label: n.querySelector('.secret-saved-label').textContent, what: n.querySelector('.secret-saved-what')?.textContent, vars: [...n.querySelectorAll('.var-chip')].map(c => c.textContent) }; })()`);
    const named = (await ws.rpc("list_secrets")).result.find((s) => s.name === "LIBRARY_LOGIN")?.description;
    check(agent.label === "Saved to Passwords & keys" && !!named && agent.what === named && agent.vars.includes("$LIBRARY_LOGIN_PASSWORD"), "a login the agent saved: “Saved to Passwords & keys”, the name it has there, and its variables", { ...agent, named });
    // (The mock's live reasoning quotes the message; the server rewrites stored replies when the turn ends.)
    check(!(await p.eval(`[...document.querySelectorAll('.msg-user .bubble-text')].some(b => b.textContent.includes('correct-horse-battery'))`)) && (await p.eval(`[...document.querySelectorAll('.msg-user .bubble-text')].some(b => b.innerText.includes(${JSON.stringify(`${named}, saved`)}))`)), "the message on screen is rewritten at once (entries_changed): no password left, a mark with that name");
  }
  if (!REAL) {
    // What I typed is nowhere on the page from the tap on Send on: my message has a mark in its place before the server
    // has it, also while it waits for the network. Afterwards it is not on this device either.
    const retryChat = (await ws.rpc("create_session", { title: "Retry key check" })).result;
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${retryChat.id}', { pane: m.workspace.focused() }))`);
    await p.waitFor(`__mod('lib/store.ts').then((m) => m.state.sessions['${retryChat.id}']?.loaded && !!document.querySelector('.pane.focused .hero .composer textarea') && !document.querySelector('.pane.focused .msg-user'))`);
    await sleep(120);
    const anywhere = `(() => { return document.body.innerHTML.includes(${JSON.stringify(KEY)}) || JSON.stringify({ ...localStorage }).includes(${JSON.stringify(KEY)}) || [...document.querySelectorAll('textarea')].some(t => t.value.includes(${JSON.stringify(KEY)})); })()`;
    const mine = `document.querySelector('.pane.focused .item.unsent .bubble-text')?.innerText === 'Use the OpenAI key OpenAI API key on retry.'`;
    const kept = `new Promise(done => { const open = indexedDB.open('tessera-unsent'); open.onsuccess = () => { const all = open.result.transaction('messages').objectStore('messages').getAll(); all.onsuccess = () => { open.result.close(); done(JSON.stringify(all.result)); }; }; })`;
    await p.eval(`__mod('lib/store.ts').then(({api}) => {
      const send = api.send;
      window.__retrySend = { api, send };
      api.send = (...args) => args[0] === '${retryChat.id}' ? new Promise((_, reject) => { window.__retrySend.fail = reject; }) : send(...args);
    })`);
    try {
      await p.eval(`document.querySelector('.pane.focused .composer textarea').focus()`);
      await p.type(`Use the OpenAI key ${KEY} on retry.`);
      check(await p.eval(`document.querySelector('.pane.focused .composer textarea').value.length`) === `Use the OpenAI key ${KEY} on retry.`.length, "(before) it is in the message box");
      await p.key("Enter", "Enter", 0, 13);
      await p.waitFor(`window.__retrySend.fail && ${mine}`);
      check(!(await p.eval(anywhere)), "while sending: a mark in my message, and the key nowhere");
      await p.eval(`__mod('lib/workspace.ts').then(m => {
        m.setDraft(m.workspace.focused(), 'New draft');
        window.__retrySend.fail(Object.assign(new Error('Not connected'), { code: 'not_sent' }));
      })`);
      await p.waitFor(`document.querySelector('.pane.focused .item.unsent .msg-user.pending')`);
      check(!(await p.eval(anywhere)) && (await p.eval(mine)), "while it waits for the network: the same, and not in the new draft or the saved ones");
      await p.eval(`window.__retrySend.api.send = window.__retrySend.send`);
      await p.waitFor(`!document.querySelector('.pane.focused .item.unsent') && document.querySelector('.pane.focused .msg-user .bubble-text')`, 10000);
      await sleep(300);
      const retryBubbles = await p.eval(`[...document.querySelectorAll('.pane.focused .msg-user .bubble-text')].map(b => b.textContent)`);
      const retryStored = (await ws.rpc("get_session", { session_id: retryChat.id })).result;
      check(retryBubbles.length === 1 && retryBubbles[0] === `Use the OpenAI key ${notice?.label} on retry.` &&
        !(await p.eval(anywhere)) && !JSON.stringify(retryStored).includes(KEY), "once it went: one clean bubble and no key in the page or stored chat", { count: retryBubbles.length });
      check(!(await p.eval(kept)).includes(KEY), "and none left on this device");
      check(await p.eval(`document.querySelector('.pane.focused .composer textarea').value === 'New draft'`), "it leaves the newer draft alone");
    } finally {
      await p.eval(`window.__retrySend.api.send = window.__retrySend.send; delete window.__retrySend;`);
    }
  }
  // the server's wording, and only it
  const parsed = await p.eval(`__mod('components/chat/SecretNotice.tsx').then(m => [
    m.savedSecrets({ level: 'info', text: 'Saved to Passwords & keys: OPENAI_API_KEY (OpenAI API key). It was taken out of your message; the agent uses it as $OPENAI_API_KEY without seeing the value.' }),
    m.savedSecrets({ level: 'info', text: 'Saved to Passwords & keys: GITHUB_TOKEN (GitHub token), NPM_TOKEN (npm token). They were taken out of your message; the agent uses them as $GITHUB_TOKEN, $NPM_TOKEN without seeing the value.' }),
    m.savedSecrets({ level: 'info', text: 'Saved to Secrets & logins: ANN (login). It was taken out of the conversation; the agent uses it as $ANN_PASSWORD, $ANN_USERNAME without seeing the value.' }),
    m.savedSecrets({ level: 'info', text: 'Your message held the stored secret $GITHUB_PASSWORD; the agent got the name instead.' }),
    m.savedSecrets({ level: 'info', text: 'Learned from this conversation — note: x' }),
    m.savedSecrets({ level: 'warning', text: "Took OpenAI API key out of your message: private chats don't keep secrets. Add it in Settings → Passwords & keys to use it." }),
  ])`);
  check(parsed[0]?.names[0] === "OPENAI_API_KEY" && parsed[0].what === "OpenAI API key" && parsed[0].vars[0] === "OPENAI_API_KEY" && !parsed[0].byAgent, "one saved key is read from the server's notice", parsed[0]);
  check(parsed[1]?.names.length === 2 && parsed[1].vars.join() === "GITHUB_TOKEN,NPM_TOKEN", "two at once", parsed[1]);
  check(parsed[2]?.kind === "login" && parsed[2].byAgent && parsed[2].vars.length === 2 && parsed[2].what === "", "a login the agent saved", parsed[2]);
  check(parsed[3]?.how === "known" && parsed[3].vars[0] === "GITHUB_PASSWORD", "a stored value typed again", parsed[3]);
  check(parsed[4] === null && parsed[5] === null, "other notices (and the private-chat warning) stay plain notices", parsed.slice(4));
  check(p.errors.length === 0, "chat: no errors in the page", p.errors);

  // ── themes and widths ──
  const shots = [];
  for (const theme of ["light", "dark"]) {
    await p.theme(theme);
    await open("commands");
    await p.waitFor(`document.querySelector('.sec .sec-mode')`).catch(async (e) => {
      await p.shot(`${SHOTS}/as-debug-${theme}.png`);
      console.log(await p.eval(`({ tab: document.querySelector('.settings-tab.active')?.textContent, body: document.querySelector('.settings-body')?.textContent.slice(0, 300), modal: !!document.querySelector('.modal') })`));
      throw e;
    });
    await p.shot(`${SHOTS}/as-security-desk-${theme}.png`);
    await open("usage");
    await p.waitFor(`document.querySelector('.usage .kpi')`, 8000);
    await sleep(400);
    await p.shot(`${SHOTS}/as-usage-desk-${theme}.png`);
    await p.key("Escape", "Escape", 0, 27);
    await sleep(300);
    await p.shot(`${SHOTS}/as-secret-notice-desk-${theme}.png`);
    shots.push(theme);
  }
  await p.close();

  for (const [name, w, h] of [["phone", 412, 915], ["fold", 884, 1104]]) {
    const m = await device();
    await m.viewport(w, h, true, 2);
    await signIn(m, `Settings ${name}`);
    for (const theme of ["dark", "light"]) {
      await m.theme(theme);
      for (const tab of ["safety", "commands", "usage"]) {
        await m.eval(`__mod('lib/ui.ts').then(u => { u.setDrawerOpen(false); u.openSettings(${JSON.stringify(tab)}); })`);
        await sleep(1100);
        await m.shot(`${SHOTS}/as-${tab}-${name}-${theme}.png`);
        const overflow = await m.eval(`(() => { const b = document.querySelector('.settings-body'); return b.scrollWidth - b.clientWidth; })()`);
        check(overflow <= 1, `${name} ${theme}: ${tab} fits the width`, overflow);
        if (tab === "commands") {
          const mode = await m.eval(`(() => { const r = [...document.querySelectorAll('#sec-sandbox .sec-mode .perm-card')].map(c => c.getBoundingClientRect()); return { n: r.length, h: Math.min(...r.map(x => x.height)) }; })()`);
          check(mode.n === 3 && mode.h >= 44, `${name}: the sandbox choices are big enough to tap`, mode);
        }
        if (tab === "usage" && theme === "dark") {
          const b = await m.eval(`(() => { const e = [...document.querySelectorAll('.usage-pricing button')].find(x => x.textContent === 'Subscription'); e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
          await m.tap(b[0], b[1]);
          await sleep(500);
          await m.shot(`${SHOTS}/as-usage-sub-${name}-${theme}.png`);
          check((await m.eval(`document.querySelector('.usage-pricing [aria-checked="true"]').textContent`)) === "Subscription", `${name}: tapping Subscription switches the view`);
          const over2 = await m.eval(`(() => { const b = document.querySelector('.settings-body'); return b.scrollWidth - b.clientWidth; })()`);
          check(over2 <= 1, `${name}: the subscription view fits too`, over2);
          await m.tap(...(await m.eval(`(() => { const e = [...document.querySelectorAll('.usage-pricing button')].find(x => x.textContent === 'API prices'); e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`)));
          await sleep(300);
        }
      }
      await m.eval(`__mod('lib/ui.ts').then(u => u.setSettingsTab(null))`);
      await m.eval(`__mod('lib/workspace.ts').then(w => w.openSession(${JSON.stringify(ses.id)}))`);
      await sleep(900);
      await m.shot(`${SHOTS}/as-secret-notice-${name}-${theme}.png`);
      const fits = await m.eval(`(() => { const n = document.querySelector('.pane.focused .secret-mark'); if (!n) return null; const r = n.getBoundingClientRect(), b = n.closest('.bubble').getBoundingClientRect(); return r.right <= b.right + 1 && r.left >= b.left - 1 && b.right <= innerWidth + 1 && b.left >= -1; })()`);
      check(fits === true, `${name} ${theme}: the mark fits its message, and that the screen`, fits);
    }
    check(m.errors.length === 0, `${name}: no errors`, m.errors);
    await m.close();
  }
  ws.close();
  finish();
});
