// Settings → Updates and what is seen elsewhere while Tessera takes a new version, against the mock's whole story:
// the server is really gone for a moment and comes back as another version. The app's native side is a stand-in
// (update-shell.mjs): nothing is downloaded or installed, and what an installer does on a real computer isn't shown here.
import { APP, MOCK, SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";
import { asApp } from "./update-shell.mjs";

const NOTES = ["One press updates every computer.", "Chats open faster.", "Third thing.", "Fourth thing.", "Fifth thing.", "Sixth thing."];
const latest = { version: "0.3.1", notes: NOTES };
const READY = { status: { current: "0.3.0", latest } };
const set = (body) => mock("/__mock/updates", body);
const pressed = async () => (await (await fetch(`${MOCK}/__mock/updates`)).json()).presses ?? [];
const ui = (p, js) => p.eval(`__mod('lib/ui.ts').then((u) => { ${js} })`);
const open = async (p) => { await ui(p, "u.openSettings('updates')"); await p.waitFor(`document.querySelector('.update-title')`); await sleep(250); };
/** What the page says, as it is read. */
const says = (p) => p.eval(`(() => {
  const t = (s) => document.querySelector(s)?.innerText.trim().replace(/\\s+/g, ' ') ?? null, card = document.querySelector('.update-card');
  return card && { face: card.dataset.face, title: t('.update-title'), line: t('.update-line'), press: t('.update-go .btn'), far: document.querySelector('.update-track')?.getAttribute('aria-valuenow') ?? null,
    news: [...card.querySelectorAll('.update-news li')].map((e) => e.textContent), command: t('.update-card .cmd-line code'),
    rows: [...document.querySelectorAll('.update-where .setting-row')].map((r) => [r.querySelector('.setting-title').textContent, r.querySelector('.update-version')?.textContent, r.querySelector('.update-says')?.textContent || r.querySelector('.setting-help > span')?.textContent, r.querySelector('.btn')?.textContent, r.querySelector('code')?.textContent].map((x) => x || '-').join('|')) };
})()`);
const until = (p, title, ms = 12000) => p.waitFor(`document.querySelector('.update-title')?.textContent === ${JSON.stringify(title)}`, ms).then(() => true, () => false);
const press = (p) => p.click(".update-go .btn-primary");
const calls = (p, cmd) => p.eval(`__shell.calls.filter((c) => c.cmd === ${JSON.stringify(cmd)}).map((c) => c.args)`);
/** Everything the page's card and the bar said since, one after the other. */
const listen = (p) => p.eval(`(() => { window.__heard = []; const look = () => { const now = [document.querySelector('.update-title')?.textContent, document.querySelector('.update-line')?.firstChild?.textContent, document.querySelector('.offline')?.textContent].map((x) => x ?? '').join('|'); if (now !== __heard.at(-1)) __heard.push(now); }; new MutationObserver(look).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true }); look(); })()`);
const fresh = async (body) => { await mock("/__mock/reset"); await mock("/__mock/mosaics/reset"); if (body) await set(body); };
const dot = (p) => p.eval(`document.querySelector('.sb-settings, .rail [aria-label^="Settings"]')?.classList.contains('has-news') ?? null`);

run(async () => {
  // ── up to date, looking, and not reaching GitHub ──
  {
    await fresh({ status: { current: "0.3.0" } });
    const p = await device();
    await p.viewport(1440, 900);
    await signIn(p, "Updates");
    await sleep(3500);
    check(await dot(p) === false, "up to date: no mark on Settings");
    await open(p);
    let s = await says(p);
    check(s.title === "Tessera 0.3.0 is up to date" && /^Checked 5 minutes ago Check now$/.test(s.line) && !s.press, "up to date: the version, when it looked, and Check now", s);
    check(!s.news.length && await p.eval(`document.querySelector('.update-card .disclosure').textContent === "What's new in 0.3.0"`), "what this version brought is one press away");
    check(await p.eval(`document.querySelector('.settings-tab[data-tab="updates"]').innerText.replace(/\\s+/g, ' ').trim() === 'Updates 0.3.0'`), "the list of sections says the version");
    await set({ finds: { status: { problem: "GitHub can't be reached right now." } } });
    await p.click(".update-check");
    await p.waitFor(`document.querySelector('.update-card').dataset.face === 'unknown'`);
    s = await says(p);
    check(s.title === "Tessera 0.3.0" && s.line === "GitHub can't be reached right now." && s.press === "Try again", "a look that failed: why, in the server's words, and it no longer says up to date", s);
    await p.shot(`${SHOTS}/updates-unknown.png`);
    await set({ finds: { status: { problem: null, checked_at: Date.now(), latest } } });
    await p.clickText(".update-go .btn", "Try again");
    check(await until(p, "Tessera 0.3.1 is ready"), "Try again finds the new version", await says(p));
    s = await says(p);
    check(/ · 31 MB$/.test(s.line) && /24/.test(s.line) && s.press === "Update", "ready: its day, its size and one button", s);
    check(s.news.join() === NOTES.slice(0, 5).join(), "five lines of what is new, no more", s.news);
    await p.eval(`window.open = (u) => { window.__opened = u; return null; }`);
    await p.clickText(".update-news .link-btn", "All changes");
    check(await p.eval(`window.__opened`) === "https://github.com/KC-ctrl095/Tessera/releases/tag/v0.3.1", "All changes leads to the version's own page", await p.eval(`window.__opened`));

    // The switches: two, and what they do reaches the server.
    const row = (id) => `#${id} .toggle`;
    check(await p.eval(`document.querySelectorAll('.updates .toggle').length === 2 && document.querySelector('${row("update-check")}').ariaChecked === 'true' && document.querySelector('${row("update-auto")}').ariaChecked === 'false'`), "two switches: looking is on, installing at night is off");
    await p.click(row("update-auto")); await sleep(300);
    let now = (await (await fetch(`${MOCK}/__mock/updates`)).json()).status;
    check(now.auto && now.check, "installing at night is saved", now);
    await p.click(row("update-check")); await sleep(300);
    now = (await (await fetch(`${MOCK}/__mock/updates`)).json()).status;
    check(!now.auto && !now.check && await p.eval(`document.querySelector('${row("update-auto")}').ariaChecked === 'false'`), "without looking there is nothing to install: both are off", now);
    await p.close();
  }

  // ── a day-old look is made again as the page opens, unless looking is off ──
  {
    await fresh({ status: { current: "0.3.0", checked_at: Date.now() - 26 * 3600_000 }, finds: { status: { latest, checked_at: Date.now() } } });
    const p = await device(); await p.viewport(1440, 900); await signIn(p, "Stale look"); await open(p);
    check(await until(p, "Tessera 0.3.1 is ready", 5000), "opened after a day: it looks by itself", await says(p));
    await set({ status: { latest: { version: "0.3.0" }, check: false, checked_at: Date.now() - 26 * 3600_000 }, finds: { status: { latest } } });
    await ui(p, "u.setSettingsTab(null)"); await sleep(200); await open(p); await sleep(900);
    check((await says(p)).title === "Tessera 0.3.0 is up to date" && /1 day ago|26 hours ago/.test((await says(p)).line), "with looking switched off it only says how old the look is", await says(p));
    await p.close();
  }

  // ── one press, on a computer in a browser, with a second device looking on ──
  {
    await fresh({ ...READY, story: { download: 1500, wait: 700, away: 3500, heal: 500, computer: 1200 }, });
    await set({ status: { computers: [{ id: "m1", name: "Workshop PC", version: "0.3.0", state: "ready" }, { id: "m2", name: "Kitchen laptop", version: "0.3.0", state: "offline" }] } });
    const p = await device(), other = await device();
    await p.viewport(1440, 900); await signIn(p, "Presses");
    await other.viewport(412, 915, true, 2); await signIn(other, "Looks on");
    await p.waitFor(`document.querySelector('.has-news')`, 9000).catch(() => {});
    check(await dot(p) === true && await p.eval(`document.querySelector('.sb-settings').getAttribute('aria-label') === 'Settings, a new version is ready'`), "a new version: a mark on Settings, said to a screen reader too");
    await ui(p, "u.openSettings()"); await sleep(300);
    check(await p.eval(`/0\\.3\\.1 is ready/.test(document.querySelector('.settings-tab[data-tab="updates"]').innerText) && !!document.querySelector('.settings-tab[data-tab="updates"] .settings-tab-icon.has-news')`), "…and at its line in the list");
    check(await p.eval(`(() => { const e = document.querySelector('.settings-tab-icon.has-news'), r = e.getBoundingClientRect(), i = e.querySelector('.icon').getBoundingClientRect(); return getComputedStyle(e).display === 'flex' && Math.abs(r.width - i.width) < 1 && Math.abs(r.height - i.height) < 1 && getComputedStyle(e).position === 'relative'; })()`), "…at the corner of its icon");
    await open(p); await open(other);
    check(await dot(p) === false, "the mark goes once the page was seen");
    let s = await says(p);
    check(s.rows.join() === "This server|0.3.0|-|-|-,Workshop PC|0.3.0|-|-|-,Kitchen laptop|0.3.0|Not connected|-|-" || s.rows.slice(0, 3).join() === "This server|0.3.0|-|-|-,Workshop PC|0.3.0|-|-|-,Kitchen laptop|0.3.0|Not connected|-|-", "each computer in one line with its version; the button above brings them along", s.rows);
    // A half-written message, and where things stand.
    await ui(p, "u.setSettingsTab(null)"); await sleep(250);
    await p.click(".pane.focused .composer textarea"); await p.type("Beans need poles, and");
    await sleep(600); await open(p);
    const place = () => p.eval(`JSON.stringify([...document.querySelectorAll('.update-title, .update-news, .update-news li, .setting-scope, #update-check')].map((e) => { const r = e.getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y), e.matches('.update-title') ? 0 : Math.round(r.width)]; }))`);
    const before = await place();
    for (const d of [p, other]) await listen(d);
    await p.eval(`window.__same = true`);
    await press(p);
    await p.waitFor(`Number(document.querySelector('.update-track')?.getAttribute('aria-valuenow')) > 0`);
    s = await says(p);
    check(s.title === "Updating to 0.3.1" && s.line === "Downloading…" && Number(s.far) > 0, "while it downloads: how far", s);
    check(await place() === before, "nothing on the page moves", { before, now: await place() });
    check(await p.eval(`document.activeElement === document.querySelector('.update-title')`), "the keys stay where the button was");
    check((await says(other)).title === "Updating to 0.3.1", "the second device sees the same", await says(other));
    await p.shot(`${SHOTS}/updates-downloading.png`);
    await p.waitFor(`/Starting again as 0.3.1/.test(document.querySelector('.update-line')?.textContent)`, 9000).catch(() => {});
    await p.waitFor(`__mod('lib/store.ts').then((m) => m.state.conn.state !== 'connected')`, 5000);
    await sleep(2300);
    s = await says(p);
    const bar = await p.eval(`({ bar: document.querySelector('.offline')?.textContent, warn: !!document.querySelector('.offline.warn'), dot: document.querySelector('.conn-badge')?.dataset.state, words: document.body.innerText.match(/disconnected|offline|can't reach|not connected to/gi) })`);
    check(s.title === "Updating to 0.3.1" && s.line === "Starting again as 0.3.1…" && await place() === before, "the server is away: the page stays, and says why", s);
    check(bar.bar === "Updating" && !bar.warn && bar.dot === "connecting" && !bar.words, "the bar says Updating, nothing says it is lost", bar);
    await p.shot(`${SHOTS}/updates-away.png`); await other.shot(`${SHOTS}/updates-away-phone.png`);
    // Back: this browser's page is the old version's, so it loads itself again, once.
    await p.waitFor(`!window.__same && document.querySelector('.update-title')?.textContent === 'Updated to 0.3.1'`, 15000).catch(() => {});
    s = await says(p);
    check(!(await p.eval(`!!window.__same`)) && s?.title === "Updated to 0.3.1", "back as the new version: the page is a fresh one and says it went well", s);
    check(s?.news.length === 5, "what is new stays there to read", s);
    await p.eval(`window.__same = true`); await sleep(3500);
    check(await p.eval(`!!window.__same`), "it loads itself once, not again and again");
    check(await p.eval(`document.querySelector('.pane.focused .composer textarea').value`) === "Beans need poles, and", "the half-written message is still there");
    await other.waitFor(`document.querySelector('.update-title')?.textContent === 'Updated to 0.3.1'`, 9000).catch(() => {});
    check((await says(other))?.title === "Updated to 0.3.1", "the second device: the same", await says(other));
    await p.waitFor(`[...document.querySelectorAll('.update-where .setting-row')].some((r) => /Workshop PC/.test(r.textContent) && r.querySelector('.update-version').textContent === '0.3.1')`, 6000).catch(() => {});
    s = await says(p);
    check(s.rows.includes("Workshop PC|0.3.1|-|-|-") && s.rows.includes("Kitchen laptop|0.3.0|Not connected|-|-"), "the computer that could follows by itself, the one that is off says so", s.rows);
    const all = await pressed();
    check(all.length === 1 && all[0].version === "0.3.1" && all[0].computers === true, "one press, one request, the other computers with it", all);
    check(!p.errors.filter((e) => !/WebSocket|ERR_/.test(e)).length, "no page errors", p.errors);
    await p.close(); await other.close();
  }

  // ── a message written while it is away; a page opened while it is away; a picture that only this page has ──
  {
    await fresh({ ...READY, story: { download: 200, wait: 100, away: 7000, heal: 200 } });
    const p = await device(); await p.viewport(1440, 900); await signIn(p, "Writes meanwhile");
    await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession('ses_7d3a91e5c4b2', { pane: m.workspace.focused() }))`);
    await p.waitFor(`document.querySelector('.pane.focused .transcript')`); await sleep(500);
    const late = await device(); await late.viewport(412, 915, true, 2); await signIn(late, "Opens meanwhile"); await sleep(3200);
    await p.eval(`{const dt = new DataTransfer(); dt.items.add(new File(['only here'], 'list.bin')); const el = document.querySelector('.composer input[type="file"][multiple]'); el.files = dt.files; el.dispatchEvent(new Event('change', { bubbles: true })); window.__same = true;}`);
    await p.waitFor(`document.querySelector('.file-chip')`);
    await open(p); await press(p);
    await p.waitFor(`__mod('lib/store.ts').then((m) => m.state.conn.state !== 'connected')`, 8000);
    await late.send("Page.addScriptToEvaluateOnNewDocument", { source: `window.__screens = []; setInterval(() => { const t = document.querySelector('.connect-screen')?.innerText.replace(/\\s+/g, ' ').trim(); if (t && t !== __screens.at(-1)) __screens.push(t); }, 40);` });
    await late.reload(1800);
    const seen = await late.eval("__screens");
    check(seen.length && seen.every((t) => /Tessera is updating Starting again as 0\.3\.1/.test(t)), "opened while the server is away: it says that Tessera is updating", seen);
    await late.shot(`${SHOTS}/updates-opened-away.png`);
    await ui(p, "u.setSettingsTab(null)"); await sleep(250);
    await p.waitFor(`document.querySelector('.offline')`, 4000).catch(() => {});
    await p.click(".pane.focused .offline, .topbar .offline"); await sleep(300);
    check(await p.eval(`!!document.querySelector('.update-title')`), "pressing Updating in the bar opens the page");
    await until(p, "Updated to 0.3.1", 15000); await sleep(2500);
    check(await p.eval(`!!window.__same && !!document.querySelector('.file-chip')`), "a file that only this page holds: it isn't loaded again over it");
    await ui(p, "u.setSettingsTab(null)"); await sleep(200);
    await p.click(".pane.focused .file-chip button"); await p.waitFor(`!window.__same`, 8000).catch(() => {});
    check(!(await p.eval(`!!window.__same`)), "…and is, once the file is gone");
    await late.waitFor(`document.querySelector('.workspace')`, 15000);
    check(await late.eval(`!document.querySelector('.connect-screen')`), "the one opened meanwhile goes in by itself");
    // A message sent while it is away says what it waits for, and goes out.
    await fresh({ ...READY, story: { download: 200, wait: 100, away: 5000, heal: 200 } });
    await p.goto(APP, 1500); await signIn(p, "Writes again");
    await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession('ses_7d3a91e5c4b2', { pane: m.workspace.focused() }))`);
    await p.waitFor(`document.querySelector('.pane.focused .transcript')`); await sleep(3000);
    await open(p); await press(p);
    await p.waitFor(`__mod('lib/store.ts').then((m) => m.state.conn.state !== 'connected')`, 8000);
    await ui(p, "u.setSettingsTab(null)"); await sleep(250);
    await p.click(".pane.focused .composer textarea"); await p.type("Water the beans"); await p.key("Enter", "Enter", 0, 13);
    await p.waitFor(`/after the update/.test(document.querySelector('.pane.focused .msg-state')?.innerText)`, 4000).catch(() => {});
    check(await p.eval(`document.querySelector('.pane.focused .msg-state')?.innerText.trim()`) === "Goes out after the update", "a message sent meanwhile says when it goes", await p.eval(`document.querySelector('.pane.focused .msg-state')?.innerText`));
    await p.waitFor(`__mod('lib/store.ts').then((m) => m.state.sessions['ses_7d3a91e5c4b2']?.entries.some((e) => e.kind === 'user' && JSON.stringify(e.content).includes('Water the beans')))`, 15000).catch(() => {});
    check(await p.eval(`__mod('lib/store.ts').then((m) => m.state.sessions['ses_7d3a91e5c4b2'].entries.filter((e) => e.kind === 'user' && JSON.stringify(e.content).includes('Water the beans')).length)`) === 1, "…and goes out once, by itself");
    await p.close(); await late.close();
  }

  // ── the version before comes back; refused; far too long ──
  {
    const why = "0.3.1 started but didn't answer, so 0.3.0 runs again.";
    await fresh({ ...READY, story: { download: 200, wait: 100, away: 1500, fails: why } });
    const p = await device(); await p.viewport(1440, 900); await signIn(p, "Falls back"); await open(p); await press(p);
    await until(p, "0.3.1 couldn't be installed", 9000);
    let s = await says(p);
    check(s.title === "0.3.1 couldn't be installed" && s.line === why && s.press === "Try again", "the version before came back: said plainly, with Try again", s);
    await p.shot(`${SHOTS}/updates-failed.png`);
    await p.reload(1500); await open(p);
    check((await says(p)).line === why, "it is said after a reload too", await says(p));
    await set({ story: { download: 200, wait: 100, away: 800, heal: 100 } });
    await press(p);
    check(await until(p, "Updated to 0.3.1", 12000), "Try again goes the whole way", await says(p));
    // Out by now: a later one. Try again takes that one, and doesn't bring the bad one a second time.
    const better = { version: "0.3.2", notes: ["Starts everywhere."] };
    await fresh({ ...READY, story: { download: 200, wait: 100, away: 800, fails: why } });
    await p.goto(APP, 1000); await signIn(p, "Mended since"); await open(p); await press(p);
    await until(p, "0.3.1 couldn't be installed", 9000);
    await set({ finds: { status: { latest: better, checked_at: Date.now() } }, story: { download: 200, wait: 100, away: 800, heal: 100 } });
    await press(p);
    check(await until(p, "Updated to 0.3.2", 12000), "Try again looks first: a later version out since is the one it takes", { ...await says(p), presses: await pressed() });
    await fresh({ ...READY, refuse: "There isn't enough room: it needs 90 MB, 12 MB are free." });
    await p.goto(APP, 1000); await signIn(p, "Refused"); await open(p); await press(p);
    await until(p, "0.3.1 couldn't be installed", 5000);
    s = await says(p);
    check(s.line === "There isn't enough room: it needs 90 MB, 12 MB are free." && s.press === "Try again", "a refusal: the reason, and nothing began", s);
    // Three minutes, by this page's clock.
    await fresh({ ...READY, story: { stops: "restarting", download: 100, wait: 50, away: 9000 } });
    await p.send("Page.addScriptToEvaluateOnNewDocument", { source: `{ const real = setTimeout; window.setTimeout = (f, ms, ...a) => real(f, ms > 170000 && ms <= 180000 ? 3000 : ms, ...a); }` });
    await p.goto(APP, 1000); await signIn(p, "Waits long"); await open(p); await press(p);
    await until(p, "0.3.1 is taking longer than usual", 9000);
    s = await says(p);
    check(s.face === "late" && /is back within five minutes\. .*restart the computer Tessera runs on/.test(s.line) && s.press === "Try to connect", "far too long: what the person can do", s);
    await p.shot(`${SHOTS}/updates-late.png`);
    await p.close();
  }

  // ── by hand, and a server from before updates ──
  {
    await fresh({ status: { current: "0.3.0", latest, way: { type: "by_hand", why: "Tessera runs in a container here. Fetch its new image:", command: "docker compose pull && docker compose up -d" } } });
    const p = await device(); await p.viewport(1440, 900); await signIn(p, "By hand"); await open(p);
    let s = await says(p);
    check(s.face === "by_hand" && s.title === "Tessera 0.3.1 is ready" && !s.press && s.command === "docker compose pull && docker compose up -d" && /container/.test(await p.eval(`document.querySelector('.update-hand').innerText`)), "by hand: why, and the one command, no button that can't work", s);
    await p.eval(`document.execCommand = () => true; Object.defineProperty(navigator, 'clipboard', { value: { writeText: (t) => { window.__copied = t; return Promise.resolve(); } }, configurable: true })`);
    await p.click(".update-hand [aria-label='Copy the command']"); await sleep(200);
    check(await p.eval("window.__copied") === "docker compose pull && docker compose up -d", "the command can be copied");
    check(await p.eval(`(() => { const t = document.querySelector('#update-auto .toggle'); return t.disabled && t.ariaChecked === 'false' && /updated by hand/.test(document.querySelector('#update-auto').innerText); })()`), "installing at night is off there, with the reason");
    // Done there, the new version only has to start. The server finds that out when it is asked, and tells nobody.
    await set({ status: { way: { type: "itself" } }, quiet: true });
    await p.waitFor(`document.querySelector('.update-go .btn-primary')`, 14000).catch(() => {});
    s = await says(p);
    check(s.face === "ready" && s.press === "Update" && !s.command, "the command was run there: the open page comes to its button by itself", s);
    await fresh({ old: true, status: { current: "0.2.0" } });
    await p.goto(APP, 1000); await signIn(p, "Old server"); await open(p);
    s = await says(p);
    check(s.title === "Tessera 0.2.0" && /too old to update itself/.test(s.line) && /install\.sh \| sh$/.test(s.command) && await p.eval(`document.querySelectorAll('.updates .toggle, .updates .btn').length`) === 0, "too old a server: the install command, nothing that can't work", s);
    await p.eval(`__mod('lib/store.ts').then((m) => m.setState('server', 'home', 'C:\\\\Users\\\\ann'))`); await sleep(100);
    check(/install\.ps1 \| iex$/.test((await says(p)).command), "…on Windows, the one for Windows", await says(p));
    await p.close();
  }

  // ── the other computers and devices ──
  {
    const computers = [{ id: "m1", name: "Workshop PC", version: "0.3.0", state: "ready" }, { id: "m3", name: "Small server", version: "0.3.0", state: "by_hand", message: "It came with the system's packages", command: "sudo apt upgrade tessera" }, { id: "m4", name: "Old laptop", version: "0.3.0", state: "failed", message: "It didn't start, 0.3.0 runs again." }];
    await fresh({ status: { current: "0.3.1", latest, computers }, story: { computer: 1600 } });
    const w = await wsClient("Devices");
    await w.rpc("mock_devices", { add: [{ id: "x1", name: "Ann's phone", client: "phone", version: "0.3.0", platform: "android-arm64", last_seen: Date.now() }, { id: "x2", name: "Tablet", client: "phone", version: "0.3.1", platform: "android-arm64", last_seen: Date.now() }, { id: "x3", name: "Drawer phone", client: "phone", version: "0.2.0", last_seen: Date.now() - 90 * 86400_000 }] });
    w.close();
    const p = await device(); await p.viewport(1440, 900); await signIn(p, "Everywhere"); await open(p);
    let s = await says(p);
    check(s.title === "Tessera 0.3.1 is up to date" && s.rows.includes("Workshop PC|0.3.0|-|Update|-") && s.rows.includes("Small server|0.3.0|It came with the system's packages.|-|sudo apt upgrade tessera") && s.rows.includes("Old laptop|0.3.0|It didn't start, 0.3.0 runs again.|Try again|-"), "computers: what happens on each, and its own button where it can", s.rows);
    check(s.rows.includes("Ann's phone|0.3.0|Update it there|-|-") && s.rows.includes("Tablet|0.3.1|-|-|-") && !s.rows.some((r) => /Drawer/.test(r)), "phones and apps with their versions, not one unseen for months", s.rows);
    await p.click("[aria-label='Update Workshop PC']");
    await p.waitFor(`/Updating… \\d+%/.test(document.querySelector('.update-where').innerText)`, 3000).catch(() => {});
    check((await says(p)).rows.some((r) => /^Workshop PC\|0\.3\.0\|Updating… \d+%/.test(r)), "alone: how far it is", (await says(p)).rows);
    await p.waitFor(`/Workshop PC\\s+0\\.3\\.1/.test(document.querySelector('.update-where').innerText)`, 5000).catch(() => {});
    check((await says(p)).rows.includes("Workshop PC|0.3.1|-|-|-") && (await pressed()).at(-1).id === "m1", "…and then it runs the new one", (await says(p)).rows);
    await p.close();
    await fresh({ status: { current: "0.3.0" } });
    await p.close();
  }

  // ── this app, each way ──
  for (const [name, app, start] of [["Linux", { way: "itself" }, {}], ["Android", { way: "system", platform: "android-arm64" }, { asks: true }]]) {
    await fresh({ ...READY, story: { download: 300, wait: 100, away: 1500, heal: 100 } });
    const p = await device(); await p.viewport(1440, 900); await asApp(p, app, { start: { ms: 900, ...start } });
    await sleep(2500); await open(p);
    const mb = name === "Linux" ? 44 : 76;
    check((await says(p)).line.endsWith(` · ${mb} MB`), `${name}: the size is of all one press downloads`, await says(p));
    const w = await wsClient("Hello"); const mine = (await w.rpc("list_devices")).result.find((d) => d.name === "This app"); w.close();
    check(mine?.version === "0.3.0" && mine.platform === (app.platform ?? "linux-x86_64-desktop"), `${name}: the app tells the server its version and platform`, mine);
    await p.eval(`(() => { window.__ahead = 0; const look = () => { const t = document.querySelector('.update-track'), far = t?.getAttribute('aria-valuenow'); if (far != null) __ahead = Math.max(__ahead, 100 * t.firstElementChild.getBoundingClientRect().width / t.getBoundingClientRect().width - far); requestAnimationFrame(look); }; look(); })()`);
    await listen(p); await press(p);
    await p.waitFor(`document.querySelector('.update-line')?.textContent.includes('Downloading this app')`, 12000).catch(() => {});
    check((await says(p)).line === "Downloading this app…", `${name}: after the server it is this app's turn, without another press`, await p.eval("__heard"));
    await sleep(300); check(await p.eval("__ahead") < 2, `${name}: the bar is never further than its number`, await p.eval("__ahead"));
    if (name === "Linux") {
      check(await until(p, "Updated to 0.3.1", 12000), `${name}: the app starts again and says it went well`, await says(p));
      check((await calls(p, "app_update_start")).length === 1, `${name}: it was started once`);
    } else {
      await p.waitFor(`/Android asks/.test(document.querySelector('.update-line')?.textContent)`, 5000).catch(() => {});
      let s = await says(p);
      check(s.line === "Installing… If Android asks, say yes." && !s.press, `${name}: the word is with Android`, s);
      await p.eval("__shell.answer(false)"); await until(p, "This app couldn't be updated", 3000);
      s = await says(p);
      check(s.line === "The update was cancelled. Tessera is as it was." && s.press === "Try again", `${name}: said no: nothing has changed, and it can be asked again`, s);
      await press(p); await p.waitFor(`/Android asks/.test(document.querySelector('.update-line')?.textContent)`, 5000); await p.eval("__shell.answer(true)");
      check(await until(p, "Updated to 0.3.1", 9000), `${name}: said yes: it opens as the new version`, await says(p));
    }
    const [args] = await calls(p, "app_update_start");
    check(args?.manifest === '{"version":"0.3.1"}' && args.signature === "bW9jaw==" && (await pressed()).length === 1, `${name}: the app gets the release and its proof as the server had them`, args);
    await p.close();
  }
  { // Seen, and then installed at night: the server is the new one, and only this app is left.
    await fresh(READY);
    const p = await device(); await p.viewport(1440, 900); await asApp(p, {}); await sleep(3500);
    check(await dot(p) === true, "a new version: the mark on Settings", await dot(p));
    await open(p); await ui(p, "u.setSettingsTab(null)"); await sleep(300); await p.reload(600); await p.waitFor(`document.querySelector('.workspace')`); await sleep(3500);
    check(await dot(p) === false, "looked at: the mark stays away, also after a reload");
    await set({ status: { current: "0.3.1", latest } }); await p.reload(600); await p.waitFor(`document.querySelector('.workspace')`); await sleep(3500);
    check(await dot(p) === true, "the server has it since the night, and only this app is left: the mark is there once more");
    await open(p); const s = await says(p);
    check(s.title === "Tessera 0.3.1 is ready" && / · 13 MB$/.test(s.line) && s.press === "Update", "…and the page offers the app's own step", s);
    await p.close();
  }
  { // The page goes in the middle; the app's own failure; an app that comes back as it was.
    await fresh({ ...READY, story: { download: 300, wait: 100, away: 3000, heal: 100 } });
    let p = await device(); await p.viewport(1440, 900); await asApp(p, {}, { start: { ms: 600 } }); await sleep(2500); await open(p); await press(p);
    await p.waitFor(`__mod('lib/store.ts').then((m) => m.state.conn.state !== 'connected')`, 8000);
    await p.reload(500);
    check(await until(p, "Updated to 0.3.1", 25000) && (await calls(p, "app_update_start")).length === 1, "reloaded while the server was away: the app still comes next, and the page opens again", await says(p));
    await p.close();
    await fresh({ status: { current: "0.3.1", latest } });
    p = await device(); await p.viewport(1440, 900); await asApp(p, {}, { start: { ms: 500, fails: "The folder Tessera is in can't be written to." } }); await sleep(2500); await open(p);
    let s = await says(p);
    check(s.title === "Tessera 0.3.1 is ready" && s.press === "Update" && s.rows.includes("This app|0.3.0|-|-|-") && s.rows.includes("This server|0.3.1|-|-|-"), "the server has it, this app doesn't: ready, for the app alone", s);
    await press(p); await until(p, "This app couldn't be updated", 5000);
    s = await says(p);
    check(s.line === "The folder Tessera is in can't be written to." && s.press === "Try again" && !(await pressed()).length, "the app's own failure in its own words; the server wasn't bothered", s);
    await p.close();
    await fresh({ status: { current: "0.3.1", latest } });
    p = await device(); await p.viewport(1440, 900); await asApp(p, {}, { start: { ms: 300, comes: "old" } }); await sleep(2500); await open(p); await press(p);
    await until(p, "This app couldn't be updated", 15000);
    s = await says(p); await sleep(1500);
    check(s?.line === "The new version wasn't installed, so nothing has changed." && (await calls(p, "app_update_start")).length === 1, "an app that came back as it was says so and doesn't try again by itself", s);
    await p.close();
    await fresh({ status: { current: "0.3.1", latest } });
    p = await device(); await p.viewport(1440, 900); await asApp(p, { way: "none", why: "This app came with your system's packages. Update it there." }); await sleep(3000);
    check(await dot(p) === false, "an app that can't do it itself: no mark for something no press can do");
    await open(p); s = await says(p);
    check(s.title === "Tessera 0.3.1 is up to date" && s.rows.includes("This app|0.3.0|This app came with your system's packages. Update it there.|Release page|-"), "…its line says why, with the way to the release page", s);
    await p.close();
    // What the app itself says of the update before; one that goes on without this page.
    await fresh({ status: { current: "0.3.1", latest } });
    p = await device(); await p.viewport(1440, 900); await asApp(p, { failed: "Tessera 0.3.1 didn't open on this computer, so 0.3.0 is back." }); await sleep(2500); await open(p);
    s = await says(p); await sleep(800);
    check(s.title === "This app couldn't be updated" && /didn't open on this computer/.test(s.line) && s.press === "Try again" && !(await calls(p, "app_update_start")).length, "a new version that didn't open: the app says so, and nothing is tried by itself", s);
    check(await p.eval(`[...document.querySelectorAll('.update-news .link-btn')].some((b) => b.textContent === 'Release page')`), "…with the way to the release page");
    await p.close();
    p = await device(); await p.viewport(1440, 900); await asApp(p, { running: { stage: "downloading", percent: 40 } }, { start: { ms: 9000 } }); await sleep(1500); await open(p);
    s = await says(p);
    check(s.title === "Updating to 0.3.1" && (await calls(p, "app_update_start")).length === 1, "one that is under way since before the page: it is shown, and its end awaited", s);
    await p.close();
  }
  { // Windows with the server on the same computer: one setup for both, the other computers afterwards.
    await fresh({ status: { current: "0.3.0", latest, computers: [{ id: "m1", name: "Workshop PC", version: "0.3.0", state: "ready" }] }, story: { computer: 400 } });
    const p = await device(); await p.viewport(1440, 900);
    await asApp(p, { way: "setup", brings_server: true, platform: "windows-x86_64-desktop" }, { start: { ms: 600, install: 900 } }); await sleep(2500); await open(p);
    check((await says(p)).line.endsWith(" · 58 MB"), "Windows: one download", await says(p));
    await press(p);
    await p.waitFor(`/opens again by itself/.test(document.querySelector('.update-line')?.textContent)`, 5000).catch(() => {});
    check((await says(p)).line === "Tessera closes for a moment and opens again by itself", "Windows: what the person is about to see", await says(p));
    check(await until(p, "Updated to 0.3.1", 15000), "Windows: it opens again and says it went well", await says(p));
    await sleep(1200);
    const all = await pressed();
    check(all.length === 1 && all[0].version === "0.3.1" && (await says(p)).rows.includes("Workshop PC|0.3.1|-|-|-"), "Windows: the server isn't asked before it is there, and then the other computer follows", [all, (await says(p)).rows]);
    await p.close();
  }

  // ── only what the project signed: nothing of the way before is asked for any more ──
  {
    await fresh({ status: { current: "0.3.0" } });
    const p = await device(); await p.viewport(1440, 900); await asApp(p, { way: "setup", platform: "windows-x86_64-desktop" }); await sleep(2500); await open(p); await p.click(".update-check"); await sleep(800);
    const asked = await p.eval("__shell.calls.map((c) => c.cmd)");
    check(asked.length > 0 && asked.every((c) => c === "app_update_state" || c === "app_update_start"), "Windows: a server can't offer the app a build of its own", asked);
    check(!p.errors.length, "no page errors in the app", p.errors);
    await p.close();
  }

  // ── the bell, the search, the help page, the keys, a narrow screen with large letters ──
  {
    await fresh(READY);
    const w = await wsClient("Bell"); await w.rpc("mock_inbox", { add: { title: "Tessera 0.3.1 is ready", body: "", kind: "update", from: "Tessera", source: "system", source_key: "updates" } });
    const p = await device(); await p.viewport(1440, 900); await signIn(p, "Bell"); await p.waitFor(`document.querySelector('.notification-bell')`);
    await p.click(".notification-bell"); await p.waitFor(`document.querySelector('[data-kind="update"] .inbox-item')`);
    await p.click('[data-kind="update"] .inbox-item'); await p.waitFor(`document.querySelector('.update-title')`, 4000).catch(() => {});
    check(await p.eval(`!!document.querySelector('.update-title') && !document.querySelector('.notification-inbox')`), "the bell's entry opens the page");
    await sleep(500);
    check((await w.rpc("list_notification_inbox")).result.find((n) => n.kind === "update").seen, "…and is read"); w.close();
    for (const word of ["update", "version", "upgrade", "new", "release", "github"]) {
      await p.eval(`(() => { const i = document.querySelector('.settings-search input'); i.value = ${JSON.stringify(word)}; i.dispatchEvent(new InputEvent('input', { bubbles: true })); })()`);
      await p.waitFor(`document.querySelector('[data-setting-result="app-versions"], .settings-query .settings-tab[data-tab="updates"]')`, 3000).catch(() => {});
      check(await p.eval(`!!document.querySelector('[data-setting-result="app-versions"], .settings-query .settings-tab[data-tab="updates"]')`), `the search finds it by "${word}"`);
    }
    await p.eval(`(() => { const i = document.querySelector('.settings-search input'); i.value = ''; i.dispatchEvent(new InputEvent('input', { bubbles: true })); })()`);
    await ui(p, "u.openSettings('help')"); await p.waitFor(`document.querySelector('.help-guides')`);
    check(await p.eval(`!document.querySelector('.app-updates, .help-version, #help-updates') && document.querySelectorAll('.settings-tab[data-tab="updates"]').length === 1`), "Help & tour has no second way to it: the list beside it has the one");
    await p.click('.settings-tab[data-tab="updates"]'); await p.waitFor(`document.querySelector('.update-title')`);
    // With the keys alone.
    await set({ story: { download: 300, wait: 50, away: 900, heal: 50 } });
    await p.eval(`document.querySelector('.update-title').focus()`); await p.key("Tab", "Tab", 0, 9);
    const on = await p.eval(`document.activeElement.innerText`);
    const tree = await p.eval(`[...document.querySelectorAll('.updates button')].map((b) => b.getAttribute('aria-label') || b.innerText.trim()).filter((x) => !x).length`);
    check(on === "Update" && tree === 0, "the keys reach Update first, and every button has a name", { on, tree });
    await p.key("Enter", "Enter", 0, 13);
    await p.waitFor(`document.querySelector('[role="progressbar"]')`, 3000).catch(() => {});
    check(await p.eval(`document.querySelector('[role="progressbar"]')?.getAttribute('aria-label') === 'Updating to 0.3.1' && document.querySelector('.update-text').getAttribute('role') === 'status'`), "the progress has a name, and what happens is said aloud");
    check(await until(p, "Updated to 0.3.1", 12000), "Enter does it");
    await p.close();
  }
  for (const [name, theme, body] of [["ready", "dark", READY], ["hand", "light", { status: { current: "0.3.0", latest, way: { type: "by_hand", why: "Tessera runs in a container here. Fetch its new image:", command: "docker compose pull tessera && docker compose up -d tessera" } } }]]) {
    await fresh(body);
    const p = await device(); await p.viewport(344, 882, true, 2.625); await signIn(p, "Narrow");
    await p.theme(theme); await p.eval(`__mod('lib/prefs.ts').then((m) => m.setPrefs('fontSize', 22))`).catch(() => {});
    await open(p); await sleep(300);
    const fits = await p.eval(`(() => { const b = document.querySelector('.settings-body'), out = [...b.querySelectorAll('.updates *')].filter((e) => { const r = e.getBoundingClientRect(); return r.width && (r.right > innerWidth + 1 || r.left < -1); }).map((e) => e.className || e.tagName); const small = [...b.querySelectorAll('.updates :is(.btn, .cmd-line button)')].filter((e) => e.getBoundingClientRect().height < 43.5).map((e) => e.innerText); return { wide: b.scrollWidth - b.clientWidth, out, small, fs: getComputedStyle(document.documentElement).fontSize }; })()`);
    check(fits.wide <= 1 && !fits.out.length && !fits.small.length, `344 px with the largest letters, ${name}: all in view, all big enough for a finger`, fits);
    await p.shot(`${SHOTS}/updates-large-${name}.png`);
    await p.close();
  }
  finish();
});
