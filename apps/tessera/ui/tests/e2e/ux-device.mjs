// Settings → Devices on mock browser and mock desktop shell, with matching review captures.
import { APP, MOCK, SHOTS, check, device, finish, mock, run, signIn, wsClient } from "./cdp.mjs";
import { shellScript, deviceTab, choosePreset } from "./machines-shell.mjs";

const matrix = [[344, 882, true], [412, 915, true], [840, 884, true], [1440, 900, false]];
const q = (s) => `document.querySelector(${JSON.stringify(s)})`;
const wait = (p, s) => p.waitFor(q(s));
const open = (p, tab) => p.eval(`__mod('lib/ui.ts').then(m => m.openSettings(${JSON.stringify(tab)}))`);
const select = (p, s) => p.eval(`${q(s)}.click()`);

run(async () => {
  await mock("/__mock/reset");
  const ws = await wsClient("Device review fixtures");
  const shared = (await ws.rpc("create_session", { title: "Garden chat" })).result;
  await ws.rpc("update_session", { session_id: shared.id, permission: "ask" });
  await ws.rpc("list_machines");
  const response = await fetch(`${MOCK}/api/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "123456", device_name: "Desktop app on devbox" }) });
  const { token } = await response.json();
  const p = await device();
  await signIn(p, "Review browser");
  const a = await device();
  await a.send("Page.addScriptToEvaluateOnNewDocument", { source: shellScript(token) });
  await a.goto(APP, 1400);
  await a.waitFor(q(".workspace"), 30000);
  await a.eval(`__mod('lib/workspace.ts').then(m => m.openSession(${JSON.stringify(shared.id)}, { pane: m.workspace.focused() }))`);
  await a.waitFor(`document.querySelector('.workspace')?.textContent.includes('Garden chat')`);
  await a.eval(`Object.assign(window.__node, { enabled: true, running: true, connected: true, paired: true, preset: 'work_in_folders', startup_changes: 2,
    scope: { folders: [{ path: '/home/me/code', write: true }], commands: true, ask: 'chat', webviews: true, timeout_secs: 300 } })`);
  await open(p, "devices");
  await wait(p, ".dev-list");

  const fits = (page) => page.eval(`(() => { const b = ${q('.settings-body')}; return b.scrollWidth <= b.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1; })()`);
  for (const [w, h, mobile] of matrix) for (const theme of ["dark", "light"]) {
    const label = `${w}/${theme}`;
    for (const page of [p, a]) {
      await page.viewport(w, h, mobile);
      await page.theme(theme);
    }
    const shot = async (page, name, where) => {
      if (w === 840) return;
      if (where) await page.eval(`${q(where)}.scrollIntoView({block:'start'})`);
      else await page.eval(`${q('.settings-body')}.scrollTop = 0`);
      await page.eval(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
      await page.shot(`${SHOTS}/after-${name}-${w}-${theme}.png`);
    };
    const pick = async (name) => {
      await p.click(".dev-add-btn");
      await wait(p, ".menu-item");
      if (name === "app") await shot(p, "add-menu");
      await p.clickText(".menu-item", ({ app: "Connect an app", voice: "Connect voice to one chat", machine: "Let agents use a computer" })[name]);
    };
    await open(p, "devices");
    await wait(p, ".dev-list");
    const groups = await p.eval(`[...document.querySelectorAll('.dev-list > li')].map(e => e.classList.contains('dev-group') ? e.textContent : e.querySelector('.dev-name').textContent)`);
    check(await p.eval(`document.querySelector('#computer-permissions h3').textContent`) === "This device" && groups[0] === "Review browser" && groups.includes("My other devices") && groups.indexOf("Desktop") > groups.indexOf("Computers agents can use") && groups.filter((x) => x === "Desktop").length === 1, `${label}: one grouped Devices list`, groups);
    check(await p.eval(`['paused', 'offline'].every(state => !!document.querySelector('.dev-item[data-state="' + state + '"] .dev-mbadge'))`), `${label}: available, paused and offline computers are distinct`);
    await shot(p, "devices");
    await p.click('.dev-item[data-entry="dev_desktop"] .dev-row');
    await wait(p, ".dev-machine");
    check(await p.eval(`document.querySelector('.dev-item.open .dev-meta').textContent.includes('Tessera app and machine for agents') && !document.querySelector('.dev-machine [role=switch], .dev-machine [role=radio]')`), `${label}: both roles on one row, with no remote permission writer`);
    check(await fits(p), `${label}: the remote computer fits`);
    check(await p.eval(`(() => {
      const buttons = [...document.querySelectorAll('.mach-actions button')];
      return buttons.length === 3 && buttons[1].getAttribute('aria-label') === 'Pause Desktop' && buttons[2].textContent.trim() === 'Turn off agent access' &&
        buttons.every(b => b.offsetTop === buttons[0].offsetTop && b.offsetHeight ${mobile ? '>= 44' : '=== 32'} && b.offsetWidth >= 44);
    })()`), `${label}: Activity, Pause and Turn off agent access share one row at the right target size`);
    await shot(p, "remote-computer", ".dev-item.open");
    await select(p, '.dev-item[data-entry="dev_desktop"] .dev-row');
    await pick("app");
    await wait(p, ".dev-add .code-big");
    check(await p.eval(`(() => { const card = ${q('.dev-add .pair-card')}; return /shared chats and settings/.test(card.textContent) && /Works once. Expires in/.test(card.textContent) && [...card.querySelectorAll('.pair-copies button')].every(b => b.offsetHeight >= 44); })()`), `${label}: app pairing explains access and expiry before 44px copy buttons`);
    check(await fits(p), `${label}: app pairing fits`);
    // Keep codes and QR credentials out of hand-in pictures, even in the throwaway fixture.
    await p.eval(`(() => { ${q('.dev-add .code-big')}.textContent = '0000 0000'; const qr = ${q('.dev-add .pair-qr svg, .dev-add .pair-qr canvas')}; if (qr) qr.style.visibility = 'hidden'; })()`);
    await shot(p, "pair-app", ".dev-add");
    await p.click(".dev-add-head button");
    await pick("voice");
    await wait(p, ".dev-voice-select");
    await p.eval(`(() => { const s = ${q('.dev-voice-select')}; s.value = ${JSON.stringify(shared.id)}; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await shot(p, "pair-voice", ".dev-add");
    await p.click(".dev-voice-add .btn-primary");
    await wait(p, ".dev-add .code-big");
    const voiceCode = await p.eval(`${q('.dev-add .code-big')}.textContent`);
    check(/^\d{4}-\d{4}$/.test(voiceCode) && !(await p.eval(q(".dev-add .pair-qr"))), `${label}: voice pairing uses a separate code without an app QR`);
    await p.eval(`${q('.dev-add .code-big')}.textContent = '0000-0000'`);
    check(await p.eval(`${q('.dev-voice-add')}.textContent.includes('voice-only connection to one chat') && ${q('.dev-voice-add')}.textContent.includes('Give it only to your own device')`), `${label}: voice pairing says what it can and cannot access`);
    await shot(p, "voice-code", ".dev-add");
    await p.click(".dev-add-head button");
    await pick("machine");
    await wait(p, ".dev-enable-cmd code");
    check(await p.eval(`${q('.dev-steps')}.textContent.includes("on the computer you're adding") && ${q('.dev-enable-cmd code')}.textContent === "tessera node enable 'tessera://pair…'"`) && await fits(p), `${label}: private machine command is masked, labeled and fits`);
    await shot(p, "add-computer", ".dev-add");
    await p.click(".dev-add-head button");
    await open(p, "activity");
    await wait(p, ".act-row");
    const activity = await p.eval(`[...document.querySelectorAll('.act-row')].map(row => [row.textContent, row.querySelector('time').dateTime])`);
    check(activity.length === 4 && activity[0][0].includes('Ran cargo build --release') && activity[0][0].includes('Desktop') && activity[0][0].includes('Done') && activity.every((x, i) => !i || activity[i - 1][1] >= x[1]) && await fits(p), `${label}: server activity is newest first, named, readable and fits`, activity);
    check(await p.eval(`(() => {
      const badge = ${q('.act-row .act-outcome.badge-err')};
      return badge.textContent === 'Refused' && parseFloat(getComputedStyle(badge).paddingLeft) >= 5 && parseFloat(getComputedStyle(badge).paddingRight) >= 5;
    })()`), `${label}: Refused has space on both sides inside the badge`);
    await shot(p, "activity");
    await p.click('.act-row');
    check(await p.eval(`${q('.act-row')}.getAttribute('aria-expanded') === 'true'`), `${label}: an activity entry shows exact time on tap`);
    await open(a, "thiscomputer");
    await wait(a, ".mach-access");
    check(await a.eval(`${q('#device-preset-help')}.textContent.includes('Commands can also read other files') && ${q('[data-device-preset] option:checked')}.textContent.includes('Work in folders')`), `${label}: the selected Work preset puts the wider read scope next to its name`);
    check(await a.eval(`${q('#device-preset-help')}.textContent.includes('read and change the folders you choose and run commands there')`), `${label}: Work also explains what agents can change and where commands run`);
    await shot(a, "local-presets", ".mach-access");
    check(await a.eval(`${q('.mach-ask [aria-checked=true]')}.textContent === "Use the chat's rules" && ${q('#machine-ask .setting-help')}.textContent.includes('A chat set to Ask me still asks')`) && await fits(a), `${label}: the machine adds no prompts but Ask me still asks`);
    await shot(a, "local-asking", "#machine-ask");
    await choosePreset(a, "Desktop control");

    await wait(a, ".dialog-text");
    check(await a.eval(`${q('.dialog-text')}.textContent.includes('desktop session') && ${q('.dialog-text')}.textContent.includes('outside Tessera') && ${q('[data-device-preset] option:checked')}.textContent === 'Work in folders'`), `${label}: Desktop control warns and leaves Work selected until confirmed`);
    await select(a, '.dialog-actions .btn:not([type=submit])');
    await a.waitFor(`!${q('.dialog-text')}`);
    await deviceTab(a, "more");
    await select(a, ".mach-startup .disclosure");
    await wait(a, ".mach-startup-list");
    check(await a.eval(`${q('.mach-startup .setting-help')}.textContent.includes('replaces the file you have now') && document.querySelectorAll('.mach-startup-list time').length === 2`), `${label}: recovery names the file, saved time and overwrite consequence`);
    check(await a.eval(`[...document.querySelectorAll('.mach-startup-list li')].every(li => {
      const path = li.querySelector('.mono'), button = li.querySelector('.btn');
      return path.offsetHeight < 24 && button.getBoundingClientRect().right <= li.getBoundingClientRect().right + 1 && button.offsetHeight ${mobile ? '>= 44' : '=== 32'};
    })`), `${label}: recovery paths stay on one line with Put back inside each row`);
    await shot(a, "startup-recovery", ".mach-startup");
    await open(a, "activity");
    await wait(a, ".mach-log .disclosure");
    await select(a, ".mach-log .disclosure");
    await wait(a, ".mach-log-row");
    check(await a.eval(`document.querySelectorAll('.mach-log-row').length === 3 && ${q('.mach-log-row')}.textContent.includes('Done')`) && await fits(a), `${label}: local history is separate and keeps the latest result for each action`);
    await shot(a, "local-activity", ".mach-log");
  }
  await a.eval(`Object.assign(window.__node, { os: 'windows x86_64', features: ['screen_control'], sandbox_ok: false, startup_changes: 0 }); window.__node.scope.commands = false`);
  await open(a, "thiscomputer");
  await wait(a, ".mach-access");
  check(await a.eval(`${q('#device-preset-help')}.textContent.includes('Commands are off') && ${q('[data-device-preset] option[value="full_access"]')}.title.includes('On Windows commands run without a sandbox') && ${q('[data-mach-terminal]')}.textContent.includes('Not on Windows yet')`), 'Windows distinguishes file actions, unprotected Full access and unavailable personal terminals');
  check(!p.errors.length && !a.errors.length, "no page errors on browser or desktop shell", [...p.errors, ...a.errors]);
  await p.close();
  await a.close();
  ws.close();
  finish();
});
