// Setup and pairing: connecting an AI on a first run (one screen: servers found on this computer and the network,
// Claude through their own Claude Code, ChatGPT, API keys), and what used to be steps of it where it lives now:
// remote access (tunnel state, no-domain guide) in Settings → Connection, "Copy pairing link" in Settings → Devices;
// how it looks folded, unfolded and on a desktop, dark and light; onboarding with a pasted pairing link (and pasted
// into an address field, and into Add a server); the QR scanner's viewfinder (plugin stubbed); on Windows, "Keep
// Tessera running" in the desktop app's first screen, "Start Tessera here" while it runs (the step it is on, how
// long, Stop waiting, Try again, a failure naming the log), and a Windows server (`mock_security { windows }`):
// the home-network switch says what Windows' firewall will ask. The way from the code to the first chat: first.mjs.
import { APP, SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const shown = (p, sel) => p.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); return !!e && !!e.getClientRects().length; })()`);
const text = (p, sel) => p.eval(`document.querySelector(${JSON.stringify(sel)})?.textContent ?? ''`);
/** A section of Settings, opened anew (it asks the server when it opens). */
const settings = async (p, tab, ready) => {
  await p.eval(`__mod('lib/ui.ts').then((m) => { m.setSetupOpen(false); m.setSettingsTab(null); m.openSettings(${JSON.stringify(tab)}); })`);
  await p.waitFor(`document.querySelector(${JSON.stringify(ready)})`, 10000);
  await sleep(500);
};
const settingsFit = (p) => p.eval(`(() => { const b = document.querySelector('.settings-body'); return !!b && b.scrollWidth <= b.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1; })()`);
// Nothing in the card sticks out past it (the mosaic above is wider on purpose, and clipped).
/** What sticks out of the card, or of the window, on the right: nothing should. */
const sticksOut = (p, card = ".onb-card") =>
  p.eval(`(() => { const c = document.querySelector(${JSON.stringify(card)}); if (!c) return []; const r = c.getBoundingClientRect(); return [c, ...c.querySelectorAll('*')].map((e) => [e, e.getBoundingClientRect()]).filter(([e, b]) => b.width && b.right > (e === c ? innerWidth : r.right) + 1).map(([e, b]) => e.tagName.toLowerCase() + '.' + e.getAttribute('class') + ' by ' + Math.round(b.right - r.right)); })()`);
const noSideScroll = async (p, card) => !(await sticksOut(p, card)).length;

run(async () => {
  const c = await wsClient("setup-suite");

  // ── connecting an AI on a first run ──
  for (const [w, h, mobile, dpr, tag] of [
    [1440, 900, false, 1, "desktop"],
    [375, 812, true, 2, "phone"],
  ]) {
    console.log(`— connecting an AI (${tag})`);
    await mock("/__mock/reset?fresh=1&unconfigured=1&found=1");
    await mock("/__mock/claude-code?state=missing");
    await c.rpc("mock_tunnel", { remove: true });
    const status = async () => (await c.rpc("setup_status")).result;
    const p = await device();
    await p.viewport(w, h, mobile, dpr);
    await signIn(p, `Setup ${tag}`);
    await p.waitFor(`document.querySelector('.setup-wizard')`, 8000);
    await sleep(600);
    const ways = await p.eval(`[...document.querySelectorAll('.ai-way h2')].map(e => e.textContent.trim())`);
    check(JSON.stringify(ways) === JSON.stringify(["ChatGPT", "Claude", "API key", "Your own computers"]), "one screen with the ways to an AI", ways);
    check((await text(p, "#setup-title")) === "Connect an AI" && !(await shown(p, ".setup-step")), "…and nothing else asked first", await text(p, "#setup-title"));
    // It looks around by itself: what it finds waits for a click.
    await p.waitFor(`document.querySelectorAll('.ai-found li').length >= 2`, 8000).catch(() => {});
    const own = await text(p, ".ai-own");
    check(/Ollama \(this computer\)/.test(own) && /LM Studio on 192\.168\.1\.42/.test(own), "it finds AI on this computer and the network by itself", own);
    check(await p.eval(`[...document.querySelectorAll('.ai-found li')].every(li => [...li.querySelectorAll('button')].some(b => b.textContent.trim() === 'Use'))`), "…each with a Use button");
    check((await status()).has_model === false && (await shown(p, ".setup-wizard")), "…and none is used unasked", await status());
    check(await p.eval(`[...document.querySelectorAll('.ai-chatgpt button')].some(b => /Sign in/.test(b.textContent))`), "ChatGPT: a Sign in button");
    await p.clickText(".ai-key .btn", "Enter key");
    await sleep(300);
    check(await shown(p, ".ai-key input[type=password]"), "API key: opens the key field (hidden as typed)");
    check(await p.eval(`[...document.querySelectorAll('.ai-key option')].map(o => o.textContent).join('|')`).then((t) => /OpenRouter/.test(t) && /OpenAI/.test(t) && /Anthropic/.test(t) && /Another service/.test(t)), "…for OpenRouter, OpenAI, Anthropic or another");
    check(await noSideScroll(p), "no sideways scroll with the key part open");
    await p.clickText(".ai-claude .btn", "Sign in");
    await p.waitFor(`[...document.querySelectorAll('.ai-claude .btn')].some((b) => b.textContent.trim() === 'Install Claude Code')`, 8000).catch(() => {});
    check(!(await shown(p, ".ai-key input")), "one part open at a time");
    const note = await text(p, ".ai-claude");
    check(/Pro or Max/.test(note) && /Install Claude Code/.test(note), "Claude: the plan through their own Claude Code, installed first", note);
    check(!(await p.eval(`document.querySelectorAll('.ai-claude input, .ai-claude textarea:not(.xterm-helper-textarea)').length`)), "no field for a Claude login anywhere");
    await p.clickText(".ai-claude button", "Do it by hand");
    await sleep(200);
    check(await p.eval(`[...document.querySelectorAll('.ai-claude button')].map(b => b.textContent).join('|')`).then((t) => /Anthropic’s instructions/.test(t) && /Check again/.test(t)), "…by hand: Anthropic's instructions, and Check again");
    check(await noSideScroll(p), "no sideways scroll with the Claude part open", await sticksOut(p));
    await p.shot(`${SHOTS}/setup-models-${tag}.png`);
    await p.clickText(".ai-claude .btn", "Check again");
    await sleep(700);
    check(/Install Claude Code/.test(await text(p, ".ai-claude")), "still not there: that stays the step to take", await text(p, ".ai-claude"));
    // Claude Code appears on the server: signed out ("Check again" asks anew). What is left is the sign-in.
    await mock("/__mock/claude-code?state=signed_out");
    await p.clickText(".ai-claude .btn", "Check again");
    await p.waitFor(`/claude auth login/.test(document.querySelector('.ai-claude code')?.textContent)`, 5000).catch(() => {});
    check(/claude auth login/.test(await text(p, ".ai-claude code")) && !/Install Claude Code/.test(await text(p, ".ai-claude")), "installed but signed out: the sign-in is next, with its command", await text(p, ".ai-claude"));

    // ── closing the app halfway: it comes back to this screen, whatever an older version kept here ──
    const reopen = async () => {
      await p.reload(1200);
      await p.waitFor(`document.querySelector('.setup-wizard')`, 8000).catch(() => {});
      await sleep(300);
      return text(p, "#setup-title");
    };
    check((await reopen()) === "Connect an AI", "opened again with no AI yet, it asks again");
    for (const old of ["null", '{"step":"done","marked":["phone"]}', '{"v":2,"step":"done"}']) {
      await p.eval(`localStorage.setItem('tessera.setup.' + ((JSON.parse(localStorage.getItem('tessera.clientConfig') ?? 'null'))?.active ?? 'here'), ${JSON.stringify(old)})`);
      check((await reopen()) === "Connect an AI", `what an older version kept (${old}) changes nothing`, await text(p, "#setup-title"));
    }

    // ── signed in there by hand: one press uses it ──
    await mock("/__mock/claude-code?state=ready");
    await p.waitFor(`[...document.querySelectorAll('.ai-claude button')].some(b => /^(Sign in|Use)$/.test(b.textContent.trim()))`, 5000);
    await p.eval(`[...document.querySelectorAll('.ai-claude button')].find(b => /^(Sign in|Use)$/.test(b.textContent.trim())).click()`);
    await p.waitFor(`!document.querySelector('.setup-wizard')`, 8000).catch(() => {});
    check(!(await shown(p, ".setup-wizard")) && /^claude-code/.test((await status()).default_model?.provider ?? ""), "signed in with a plan: Claude answers from now on, straight into the chat", await status());
    check((await status()).completed === true, "…and setup is done");
    await p.eval(`__mod('lib/ui.ts').then(u => u.openSetup())`);
    await p.waitFor(`document.querySelectorAll('.ai-found li').length >= 2`, 8000);
    await p.eval(`[...document.querySelectorAll('.ai-found li')].find(li => /LM Studio/.test(li.textContent)).querySelector('button').click()`);
    await p.waitFor(`!document.querySelector('.setup-wizard')`, 8000).catch(() => {});
    check((await status()).default_model?.model === "qwen3-30b-a3b", "Use on one that was found: that one answers from now on", await status());

    // ── away from home (Settings → Connection): the two ways, and the no-domain guide ──
    await settings(p, "connection", ".remote-panel .advanced-block > .disclosure");
    check(await shown(p, ".lan-toggle"), "Connection: the home network switch");
    await p.click(".remote-panel .advanced-block > .disclosure");
    await sleep(200);
    check(await shown(p, ".remote-panel .search-choice"), "…and remote access: the two ways");
    await p.clickText(".nodomain .disclosure", "No domain");
    await sleep(300);
    const nd = await text(p, ".nodomain-body");
    check(/Tailscale/.test(nd) && /domain/i.test(nd) && /quick tunnels/.test(nd), "“No domain?” explains Tailscale, a cheap domain and why not quick tunnels", nd.slice(0, 200));
    check((await p.eval(`document.querySelectorAll('.nodomain-body .link-btn').length`)) === 3, "…with links: register a domain, get Tailscale, the full guide");
    check(await settingsFit(p), "no sideways scroll there");
    await p.shot(`${SHOTS}/setup-nodomain-${tag}.png`);

    // ── the tunnel's live state ──
    await c.rpc("mock_tunnel", { hostname: "tessera.example.com", connected: false, error: "outbound connections to Cloudflare on port 7844 are blocked by a firewall" });
    await settings(p, "connection", ".tunnel-line");
    check(await shown(p, ".tunnel-line.bad"), "a tunnel that can't connect says so");
    check(/7844/.test(await text(p, ".tunnel-line")) && (await text(p, ".remote-status .strong")) === "Set up · not connected", "…with the reason, and the title doesn't claim it works", await text(p, ".remote-status"));
    await p.shot(`${SHOTS}/setup-tunnel-error-${tag}.png`);
    await c.rpc("mock_tunnel", { connected: true, error: null });
    await p.clickText(".tunnel-line .btn", "Check again");
    await sleep(700);
    // Connected, the headline says it, and the line about what is wrong is gone.
    const reached = async () => (await shown(p, ".remote-status.on")) && (await text(p, ".remote-status .strong")) === "On · Cloudflare connected" && !(await shown(p, ".tunnel-line"));
    check(await reached(), "“Check again” picks up the connected tunnel", await text(p, ".remote-status"));
    // While it connects, the panel follows it by itself.
    await c.rpc("mock_tunnel", { connected: false, error: null });
    await settings(p, "connection", ".tunnel-line");
    check(/connecting/.test(await text(p, ".tunnel-line")), "a connecting tunnel shows as connecting");
    await c.rpc("mock_tunnel", { connected: true });
    await sleep(3200);
    check(await reached(), "…and turns connected without a click", await text(p, ".remote-status"));

    // ── a phone or another computer (Settings → Devices → Add… → Connect an app) ──
    await settings(p, "devices", ".dev-add-btn");
    await p.click(".dev-add-btn");
    await p.waitFor(`document.querySelector('.menu-item')`, 5000);
    await p.clickText(".menu-item", "Connect an app");
    await p.waitFor(`document.querySelector('.pair-copy-link')`, 8000).catch(() => {});
    check(await shown(p, ".pair-copy-link"), "the pairing panel offers “Copy pairing link”");
    await p.click(".pair-copy-link");
    await sleep(300);
    check(await p.eval(`[...document.querySelectorAll('.toast')].some(t => /Pairing link copied.*private/.test(t.textContent))`), "…and says it's private when copied");
    check(await settingsFit(p), "no sideways scroll there either");
    await p.shot(`${SHOTS}/setup-phone-${tag}.png`);
    await c.rpc("mock_tunnel", { remove: true });
    console.log(`${tag} errors:`, p.errors);
    check(!p.errors.length, `no page errors (${tag}, connecting an AI)`, p.errors);
    await p.close();
  }

  // ── the desktop app's first screen, before any server: run Tessera here, or on another computer ──
  // A stand-in for the desktop shell: no saved servers, and the `tessera` program installed or not.
  const shell = (available) => `(() => {
    let n = 0;
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
      transformCallback() { return ++n; },
      async invoke(cmd) {
        switch (cmd) {
          case "servers_get": return { servers: [], active: null };
          case "local_server_detect": return { available: ${available}, running: false, url: null, saved: false };
          case "plugin:event|listen": return ++n;
          default: return null;
        }
      },
    };
  })()`;
  for (const [available, w, h, theme] of [
    [false, 1280, 860, "dark"],
    [true, 1280, 860, "light"],
  ]) {
    const tag = available ? "installed" : "not-installed";
    console.log(`— desktop app, first screen (${tag})`);
    const p = await device();
    await p.viewport(w, h);
    await p.send("Page.addScriptToEvaluateOnNewDocument", { source: shell(available) });
    await p.goto(APP, 1500);
    await p.theme(theme);
    await p.waitFor(`document.querySelector('.setup-start .onb-body button.btn-primary')`, 8000).catch(() => {});
    await sleep(600);
    check(await shown(p, ".setup-start"), `${tag}: the first screen asks where Tessera should run`);
    const start = await text(p, ".setup-start");
    if (available) {
      check(await p.eval(`[...document.querySelectorAll('.setup-start button')].some(b => /Start Tessera here/.test(b.textContent))`), "installed: “Start Tessera here”, with no code to type");
      check(!(await shown(p, ".setup-start .cmd-line")), "…and no command either");
    } else {
      check(/releases\/latest\/download\/install\.sh \| sh/.test(start), `${tag}: the one install command`, start.slice(0, 300));
      check(/One command in a terminal installs it/.test(start) && (await shown(p, ".setup-start .cmd-line")), "not installed: the one command to install it, with a copy button");
      check(!/scripts\/install\.sh/.test(start), "…never a script path from a source folder");
    }
    check(await noSideScroll(p), `${tag}: nothing sticks out sideways`);
    await p.shot(`${SHOTS}/setup-start-${tag}-${theme}.png`);
    // On another computer: the pairing link, or its address and code, after the same one command there.
    await p.click(".setup-start .setup-elsewhere");
    await p.waitFor(`document.querySelector('.link-input')`, 6000).catch(() => {});
    check((await text(p, ".onb-lede")).includes("Settings → Devices → Add…") && (await text(p, ".onb-lede")).includes("tessera pair"), "where the link comes from: the Devices menu, or the command", await text(p, ".onb-lede"));
    await p.shot(`${SHOTS}/setup-first-connect-${tag}-${theme}.png`);
    await p.clickText(".onb-ways button", "Type the address and code");
    await sleep(400);
    check(/releases\/latest\/download\/install\.sh \| sh/.test(await text(p, ".onb-howto")), "another computer: install it there with the one command, then connect", await text(p, ".onb-howto"));
    check(await noSideScroll(p), "…without sideways scroll", await sticksOut(p));
    await p.shot(`${SHOTS}/setup-start-elsewhere-${tag}-${theme}.png`);
    await p.clickText(".onb-ways button", "Run Tessera on this computer instead");
    await p.waitFor(`document.querySelector('.setup-start')`, 4000).catch(() => {});
    check(await shown(p, ".setup-start"), "…and the way back to this computer");
    check(!p.errors.length, `no page errors (first screen, ${tag})`, p.errors);
    await p.close();
  }

  // ── one that runs already is only connected to: no tick box that would change nothing ──
  {
    const p = await device();
    await p.viewport(1280, 860);
    await p.send("Page.addScriptToEvaluateOnNewDocument", { source: shell(true).replace("running: false", "running: true") });
    await p.goto(APP, 1500);
    await p.waitFor(`document.querySelector('.setup-start .onb-body button.btn-primary')`, 8000).catch(() => {});
    await sleep(400);
    const start = await text(p, ".setup-start");
    check(/Connect to it/.test(start) && !/Start Tessera/.test(start) && !(await shown(p, ".setup-start .inline-toggle")), "already running: “Connect to it”, and nothing to tick", start);
    await p.shot(`${SHOTS}/setup-start-already.png`);
    await p.close();
  }

  // ── Windows: the desktop app's "Keep Tessera running" says what it means there (the PC stays awake while plugged in) ──
  for (const [w, h, theme] of [
    [1280, 860, "light"],
    [360, 760, "dark"],
  ]) {
    console.log(`— desktop app on Windows, first screen (${w}px, ${theme})`);
    const p = await device();
    await p.viewport(w, h);
    await p.send("Page.addScriptToEvaluateOnNewDocument", { source: `Object.defineProperty(Navigator.prototype, "platform", { get: () => "Win32" });\n${shell(true)}` });
    await p.goto(APP, 1500);
    await p.theme(theme);
    await p.waitFor(`document.querySelector('.setup-start .inline-toggle')`, 8000).catch(() => {});
    await sleep(500);
    const label = await text(p, ".setup-start .inline-toggle");
    check(/Keep Tessera running: start it when I sign in to Windows/.test(label), "Windows: “Keep Tessera running: start it when I sign in to Windows”", label);
    check(/keeps running with this window closed/.test(await text(p, ".setup-keep-on")) && /stays awake while it's plugged in/.test(await text(p, ".setup-keep-on")), "…saying it keeps running with the window closed and the PC stays awake while plugged in", await text(p, ".setup-keep-on"));
    await p.click(".setup-start .inline-toggle input");
    await sleep(200);
    check(/runs until you restart or shut down this PC/.test(await text(p, ".setup-keep-on")), "…and, unticked, that it runs only until the PC restarts", await text(p, ".setup-keep-on"));
    await p.click(".setup-start .inline-toggle input");
    await sleep(200);
    check(await noSideScroll(p), `Windows first screen (${w}px): nothing sticks out sideways`);
    await p.shot(`${SHOTS}/setup-start-windows-${w}-${theme}.png`);
    check(!p.errors.length, `no page errors (Windows first screen, ${w}px)`, p.errors);
    await p.close();
  }

  // ── "Start Tessera here" while it runs: the step it is on, how long, Stop waiting; then Try again ──
  // The stand-in keeps the start pending, sends the steps as the desktop shell does, and ends the
  // start the way the shell does when "Stop waiting" is pressed.
  const STOPPED = "Stopped waiting. Tessera may still be starting in the background: press “Try again” in a moment to connect to it.";
  const startingShell = `(() => {
    let n = 0;
    const cbs = {};
    window.__events = {};
    window.__calls = [];
    window.__args = [];
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
      transformCallback(cb) { const id = ++n; cbs[id] = cb; return id; },
      async invoke(cmd, args) {
        window.__calls.push(cmd);
        window.__args.push({ cmd, args });
        switch (cmd) {
          case "servers_get": return { servers: [], active: null };
          case "local_server_detect": return { available: true, running: false, url: null, saved: false };
          case "plugin:event|listen":
            // A slow shell: the step listener takes a while to be set up.
            if (window.__listenDelay) await new Promise((r) => setTimeout(r, window.__listenDelay));
            (window.__events[args.event] ||= []).push(args.handler);
            return ++n;
          case "local_server_start": return new Promise((resolve, reject) => { window.__start = { resolve, reject }; });
          case "local_server_cancel": window.__start?.reject(${JSON.stringify(STOPPED)}); return null;
          default: return null;
        }
      },
    };
    window.__emit = (event, payload) => (window.__events[event] || []).forEach((h) => cbs[h]?.({ event, id: 0, payload }));
  })()`;
  for (const [w, h, theme] of [
    [1280, 860, "light"],
    [360, 760, "dark"],
  ]) {
    console.log(`— desktop app on Windows, starting Tessera here (${w}px, ${theme})`);
    const p = await device();
    await p.viewport(w, h);
    await p.send("Page.addScriptToEvaluateOnNewDocument", { source: `Object.defineProperty(Navigator.prototype, "platform", { get: () => "Win32" });\n${startingShell}` });
    await p.goto(APP, 1500);
    await p.theme(theme);
    await p.waitFor(`document.querySelector('.setup-start .inline-toggle')`, 8000).catch(() => {});
    await sleep(400);
    await p.clickText(".setup-start button", "Start Tessera here");
    await p.waitFor(`document.querySelector('.setup-start-status')`, 4000).catch(() => {});
    check(await shown(p, ".setup-start-status"), `starting (${w}px): a status line shows while it starts`);
    check(
      await p.eval(`[...document.querySelectorAll('.setup-start .btn-primary')].some(b => b.disabled && /Starting Tessera…/.test(b.textContent))`),
      "…the button says “Starting Tessera…” and can't be pressed twice",
    );
    check(/Starting…/.test(await text(p, ".setup-start-step")), "…“Starting…” until the first step arrives", await text(p, ".setup-start-step"));
    await p.eval(`window.__emit("tessera://local-server-progress", { stage: "installing", message: "Adding Tessera to the programs Windows starts when you sign in, and starting it…" })`);
    await sleep(300);
    check(/Adding Tessera to the programs Windows starts/.test(await text(p, ".setup-start-step")), "…then the step it is on", await text(p, ".setup-start-step"));
    await sleep(2200);
    const time = await text(p, ".setup-start-time");
    check(/^[2-9] s$/.test(time.trim()), "…and how long it has been going", time);
    await p.eval(`window.__emit("tessera://local-server-progress", { stage: "waiting", message: "Waiting for the server to answer (a first start can take a minute)…" })`);
    await sleep(300);
    check(/Waiting for the server to answer/.test(await text(p, ".setup-start-step")), "…moving on to the next step", await text(p, ".setup-start-step"));
    check(await shown(p, ".setup-start-status button"), "…with “Stop waiting” beside it");
    check(await noSideScroll(p), `starting (${w}px): nothing sticks out sideways`);
    await p.shot(`${SHOTS}/setup-start-running-${w}-${theme}.png`);
    await p.clickText(".setup-start-status button", "Stop waiting");
    await p.waitFor(`document.querySelector('.setup-start .form-error')`, 4000).catch(() => {});
    check(await p.eval(`window.__calls.includes("local_server_cancel")`), "Stop waiting asks the shell to stop waiting");
    check(
      await p.eval(`(() => {
        const last = (cmd) => window.__args.filter((a) => a.cmd === cmd).at(-1)?.args?.attempt;
        return typeof last("local_server_start") === "number" && last("local_server_start") === last("local_server_cancel");
      })()`),
      "…for this try (the start and the stop name the same attempt)",
    );
    check(/Stopped waiting\. Tessera may still be starting/.test(await text(p, ".setup-start .form-error")), "…and says it may still be starting, and what to press next", await text(p, ".setup-start .form-error"));
    check(!(await shown(p, ".setup-start-status")), "…the status line goes away");
    check(
      await p.eval(`[...document.querySelectorAll('.setup-start .btn-primary')].some(b => !b.disabled && /Try again/.test(b.textContent))`),
      "…and the button offers “Try again”",
    );
    await p.shot(`${SHOTS}/setup-start-stopped-${w}-${theme}.png`);
    // A second try that fails says why (the shell names the server's log on Windows).
    await p.clickText(".setup-start button", "Try again");
    await p.waitFor(`document.querySelector('.setup-start-status')`, 4000).catch(() => {});
    await p.eval(`window.__start.reject("The server didn't start. The end of its log says why: C:\\\\Users\\\\you\\\\AppData\\\\Roaming\\\\tessera\\\\logs\\\\tessera.log")`);
    await p.waitFor(`/log says why/.test(document.querySelector('.setup-start .form-error')?.textContent ?? '')`, 4000).catch(() => {});
    check(/The end of its log says why: C:\\Users\\you\\AppData\\Roaming\\tessera\\logs\\tessera\.log/.test(await text(p, ".setup-start .form-error")), "a start that fails names the log to look at", await text(p, ".setup-start .form-error"));
    check(await noSideScroll(p), `failed start (${w}px): the log path doesn't stick out sideways`);
    // "Stop waiting" before the start even reached the shell (its step
    // listener still being set up): nothing is started, nothing hangs.
    await p.eval(`window.__listenDelay = 1500; window.__startsBefore = window.__calls.filter((c) => c === "local_server_start").length`);
    await p.clickText(".setup-start button", "Try again");
    await p.waitFor(`document.querySelector('.setup-start-status button')`, 2000).catch(() => {});
    await p.clickText(".setup-start-status button", "Stop waiting");
    await p.waitFor(`!document.querySelector('.setup-start-status')`, 6000).catch(() => {});
    check(!(await shown(p, ".setup-start-status")), "Stop pressed before the start reached the shell: it doesn't stay on “Stopping…”");
    check(
      await p.eval(`window.__calls.filter((c) => c === "local_server_start").length === window.__startsBefore`),
      "…nothing is started",
    );
    check(/Stopped waiting\. Tessera may still be starting/.test(await text(p, ".setup-start .form-error")), "…it says it stopped waiting", await text(p, ".setup-start .form-error"));
    check(
      await p.eval(`[...document.querySelectorAll('.setup-start .btn-primary')].some(b => !b.disabled && /Try again/.test(b.textContent))`),
      "…and “Try again” works again",
    );
    await p.eval(`window.__listenDelay = 0`);
    check(!p.errors.length, `no page errors (starting Tessera here, ${w}px)`, p.errors);
    await p.close();
  }

  // ── a Windows server: the home-network switch says what Windows will ask ──
  for (const [w, h, mobile, dpr, tag, theme] of [
    [1440, 900, false, 1, "desktop", "light"],
    [344, 882, true, 3, "folded", "dark"],
    [884, 1104, true, 2.5, "unfolded", "light"],
  ]) {
    console.log(`— a Windows server (${tag})`);
    await mock("/__mock/reset");
    await c.rpc("mock_security", { windows: true });
    const p = await device();
    await p.viewport(w, h, mobile, dpr);
    await signIn(p, `Windows ${tag}`);
    await p.waitFor(`document.querySelector('.workspace')`, 10000);
    await p.theme(theme);
    await settings(p, "connection", ".lan-toggle .toggle");
    check(!(await shown(p, ".lan-firewall")), "the firewall note waits until the network switch is on");
    await p.click(".lan-toggle .toggle");
    await p.waitFor(`document.querySelector('.lan-firewall')`, 4000).catch(() => {});
    const fw = await text(p, ".lan-firewall");
    check(/Private networks/.test(fw) && /Allow/.test(fw) && /Private network/.test(fw), "network switch on a Windows server: tick Private networks, Allow, and how to make the network private", fw);
    check(await settingsFit(p), `…without sideways scroll (${tag})`);
    await p.shot(`${SHOTS}/setup-windows-lan-${tag}-${theme}.png`);
    const st = (await c.rpc("setup_status")).result;
    check(st.permission === "ask" && /on Windows/.test(st.sandbox), "without a sandbox, new chats ask first", st);
    check(!p.errors.length, `no page errors (Windows server, ${tag})`, p.errors);
    await p.close();
  }
  await c.rpc("mock_security", { windows: false });

  // ── how it looks: a phone folded and unfolded and a desktop, dark and light ──
  await mock("/__mock/reset?fresh=1&unconfigured=1&found=1");
  await mock("/__mock/claude-code?state=missing");
  for (const [w, h, mobile, dpr, tag] of [
    [344, 882, true, 3, "folded"],
    [884, 1104, true, 2.5, "unfolded"],
    [1440, 900, false, 1, "desktop"],
  ]) {
    for (const theme of ["dark", "light"]) {
      const p = await device();
      await p.viewport(w, h, mobile, dpr);
      await signIn(p, `Looks ${tag} ${theme}`);
      await p.theme(theme);
      await p.waitFor(`document.querySelector('.setup-wizard')`, 8000).catch(() => {});
      check(await shown(p, ".setup-wizard"), `${tag} ${theme}: connecting an AI opens on a first run`);
      await p.waitFor(`document.querySelectorAll('.ai-found li').length >= 1`, 8000).catch(() => {});
      await sleep(400);
      for (const part of ["", "Sign in", "Enter key"]) {
        // (Claude's: installing it, or its sign-in.)
        if (part) await p.clickText(part === "Sign in" ? ".ai-claude .btn" : ".ai-way .btn", part);
        await sleep(450);
        check(await noSideScroll(p), `${tag} ${theme}: nothing sticks out sideways${part ? ` with “${part}” open` : ""}`);
        await p.shot(`${SHOTS}/setup-${tag}-${theme}-${part.replace(/\W+/g, "-").toLowerCase() || "ai"}.png`);
      }
      check(!p.errors.length, `no page errors (${tag} ${theme})`, p.errors);
      await p.close();
    }
  }

  // ── onboarding with a pairing link (a browser with direct addresses) ──
  console.log("— onboarding: pasted link");
  await mock("/__mock/reset");
  const minted = (await c.rpc("create_pairing")).result;
  check(/^tessera:\/\/pair\?/.test(minted?.link ?? ""), "the mock mints a pairing link", minted);
  const secret = decodeURIComponent(/h=CF-Access-Client-Secret%3A([^&]+)/.exec(minted.link)?.[1] ?? "");
  {
    const p = await device();
    await p.viewport(1440, 900);
    await p.goto(APP + "?servers=1", 1800);
    await p.waitFor(`document.querySelector('.onboarding')`, 8000);
    check(await p.eval(`[...document.querySelectorAll('.onboarding button')].some(b => /Paste a pairing link/.test(b.textContent))`), "the address form offers “Paste a pairing link”");
    await p.clickText(".onboarding button", "Paste a pairing link");
    await sleep(300);
    check(await shown(p, ".link-input"), "…which shows the link field");
    await p.click(".link-input");
    await p.type("https://not-a-link.example");
    await sleep(200);
    check(/isn't a Tessera pairing link/.test(await text(p, ".onb-body .onb-says")), "something else is told apart");
    check(await p.eval(`document.querySelector('.onb-body button[type=submit]').disabled`), "…and can't be paired with");
    await p.eval(`(() => { const t = document.querySelector('.link-input'); t.value = ''; t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await p.click(".link-input");
    await p.type(minted.link);
    await sleep(300);
    check(await shown(p, ".link-summary"), "a pasted link is read back");
    const sum = await text(p, ".link-summary");
    check(/127\.0\.0\.1/.test(sum) && /tessera\.example\.com/.test(sum) && /Cloudflare Access keys included/.test(sum), "…its addresses (home and anywhere) and that the Access keys come along", sum);
    check(!(await p.eval(`document.body.innerText.includes(${JSON.stringify(secret)})`)) && secret.length > 10, "…never the secret itself");
    check(!(await shown(p, ".link-input")), "…and the pasted link itself is put away (it holds the secret)");
    check(await p.eval(`document.activeElement?.type === 'submit'`), "…with Connect ready for Enter");
    await p.clickText(".link-summary .link-btn", "Paste another");
    await sleep(200);
    check((await shown(p, ".link-input")) && !(await shown(p, ".link-summary")), "“Paste another” brings the empty field back");
    await p.click(".link-input");
    await p.type(minted.link);
    await sleep(300);
    await p.shot(`${SHOTS}/onb-link-desktop.png`);
    await p.click(".onb-body button[type=submit]");
    await p.waitFor(`document.querySelector('.workspace')`, 12000).catch(() => {});
    check(await shown(p, ".workspace"), "Connect pairs with what the link holds, and the app opens");
    const cfg = await p.eval(`JSON.parse(localStorage.getItem('tessera.clientConfig'))`);
    const srv = cfg?.servers?.[0];
    check(srv && srv.endpoints.length === 2 && srv.headers["CF-Access-Client-Secret"] === secret, "…saving both addresses and the Access headers", srv && { endpoints: srv.endpoints, headers: Object.keys(srv.headers) });
    await p.waitFor(`__mod('lib/store.ts').then(m => m.state.conn.state === 'online' || m.state.ready)`, 8000).catch(() => {});
    check(await p.eval(`__mod('lib/store.ts').then(m => m.state.ready)`), "…connected");
    console.log("onboarding errors:", p.errors);
    check(!p.errors.length, "no page errors (onboarding)");

    // ── Add a server: a link pasted into the address field fills it all in ──
    const second = (await c.rpc("create_pairing")).result;
    await p.eval(`__mod('lib/ui.ts').then(m => m.setAddServerOpen({}))`);
    await p.waitFor(`document.querySelector('.server-form #addr-home')`, 4000);
    await p.click(".server-form #addr-home");
    await p.type(second.link);
    await sleep(300);
    const v = await p.eval(`({ home: document.querySelector('#addr-home').value, remote: document.querySelector('#addr-remote').value, code: document.querySelector('.server-form .code-input').value, adv: document.querySelector('.server-form .disclosure .count')?.textContent })`);
    check(/127\.0\.0\.1/.test(v.home) && /tessera\.example\.com/.test(v.remote) && v.code.replace(/\D/g, "") === second.code.replace(/\D/g, "") && v.adv === "2", "Add a server: a pasted link fills in the addresses, the code and the two headers", v);
    await p.shot(`${SHOTS}/addserver-link-desktop.png`);
    await p.clickText(".server-form button[type=submit]", "Pair");
    await sleep(1500);
    check(!(await shown(p, ".server-form")), "…and pairs");
    await p.close();
  }

  // ── a link pasted into the home address field of first-run onboarding ──
  {
    const third = (await c.rpc("create_pairing")).result;
    const p = await device();
    await p.viewport(375, 812, true, 2);
    await p.goto(APP + "?servers=1", 1800);
    await p.waitFor(`document.querySelector('#addr-home')`, 8000);
    await p.click("#addr-home");
    await p.type(third.link);
    await sleep(300);
    check((await shown(p, ".link-summary")) && !(await shown(p, ".link-input")), "a link pasted as the address switches to the link, read back (phone size)");
    check(await noSideScroll(p, ".onb-card"), "…without sideways scroll");
    await p.shot(`${SHOTS}/onb-link-phone.png`);
    await p.close();
  }

  // ── the scanner's viewfinder (the camera plugin stubbed) ──
  for (const [w, h, dpr, tag] of [
    [375, 812, 2, "phone"],
    [673, 841, 2.625, "fold"],
  ]) {
    console.log(`— scanner (${tag})`);
    const p = await device();
    await p.viewport(w, h, true, dpr);
    await p.goto(APP + "?servers=1", 1500);
    await p.waitFor(`document.querySelector('.onboarding')`, 8000);
    await p.eval(`(() => {
      window.__calls = [];
      window.__TAURI_INTERNALS__ = {
        transformCallback: (cb) => { const id = Math.floor(Math.random() * 1e9); window['_' + id] = cb; return id; },
        invoke: (cmd, args) => { window.__calls.push(cmd); if (cmd === 'plugin:barcode-scanner|scan') return new Promise((r) => (window.__scanResolve = r)); return Promise.resolve(null); },
      };
      window.__scanP = __mod('components/Scanner.tsx').then((m) => m.scanQr());
    })()`);
    // The scanner loads on demand: give it time on a busy machine.
    await p.waitFor(`document.querySelector('.scanner.live .scanner-frame')`, 8000).catch(() => {});
    await sleep(300);
    const g = await p.eval(`(() => { const f = document.querySelector('.scanner-frame').getBoundingClientRect(), hn = document.querySelector('.scanner-hint').getBoundingClientRect(), c = document.querySelector('.scanner-cancel').getBoundingClientRect(); return { cx: f.x + f.width / 2, cy: f.y + f.height / 2, w: f.width, h: f.height, hintBottom: hn.bottom, top: f.top, bottom: f.bottom, cancelTop: c.top, cancelBottom: c.bottom, vw: innerWidth, vh: innerHeight }; })()`);
    check(await p.eval(`document.documentElement.classList.contains('scanning') && !!document.querySelector('.scanner.live')`), "scanning: the viewfinder is up (live)");
    check(Math.abs(g.cx - g.vw / 2) < 1.5 && Math.abs(g.cy - g.vh / 2) < 1.5 && Math.abs(g.w - g.h) < 0.5 && g.w >= 200, "…a square cutout in the middle of the screen", g);
    check(g.hintBottom <= g.top - 12 && g.cancelTop >= g.bottom + 12 && g.cancelBottom <= g.vh, "…the hint above it, Cancel below it", g);
    check(await p.eval(`getComputedStyle(document.getElementById('root')).visibility === 'hidden' && getComputedStyle(document.documentElement).backgroundColor === 'rgba(0, 0, 0, 0)'`), "…the app hidden and the page see-through (the camera is behind it)");
    check(/tessera pair/.test(await text(p, ".scanner-hint")), "…the hint says where the code comes from");
    check((await p.eval(`window.__calls`)).includes("plugin:barcode-scanner|scan"), "…and the camera was asked for (windowed)");
    await p.shot(`${SHOTS}/scanner-${tag}.png`);
    await p.eval(`window.__scanResolve({ content: ' tessera://pair?v=1&c=12345678 ', format: 'QR_CODE' })`);
    await sleep(60);
    check(await shown(p, ".scanner.found"), "a code read: the viewfinder covers the camera at once");
    const got = await p.eval(`window.__scanP`);
    await sleep(300);
    check(got === "tessera://pair?v=1&c=12345678" && !(await p.eval(`document.documentElement.classList.contains('scanning')`)) && !(await shown(p, ".scanner-host")), "…returns the text and goes away", got);
    // Cancel: the camera stops, nothing is returned.
    await p.eval(`window.__calls = []; window.__scanP = __mod('components/Scanner.tsx').then((m) => m.scanQr()); 0`);
    await p.waitFor(`document.querySelector('.scanner-cancel')`, 8000).catch(() => {});
    await sleep(200);
    await p.click(".scanner-cancel");
    const none = await p.eval(`window.__scanP`);
    await sleep(300);
    check(none === null && (await p.eval(`window.__calls.includes('plugin:barcode-scanner|cancel')`)) && !(await shown(p, ".scanner-host")), "Cancel stops the camera and returns nothing");
    console.log(`${tag} errors:`, p.errors);
    check(!p.errors.length, `no page errors (${tag} scanner)`);
    await p.close();
  }
  // ── Windows desktop app: the server on this PC didn't start again when the app opened (after an update) ──
  // Said on the connect screen with where its log is, and "Start it again" tries once more.
  const WHY = "Tessera's server on this computer didn't start again within a minute. What it wrote is in C:\\Users\\me\\AppData\\Roaming\\tessera\\logs\\tessera.log.";
  const recoveryShell = `(() => {
    let n = 0;
    const cbs = {};
    window.__events = {};
    window.__calls = [];
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
      transformCallback(cb) { const id = ++n; cbs[id] = cb; return id; },
      async invoke(cmd, args) {
        window.__calls.push(cmd);
        switch (cmd) {
          case "servers_get": return { servers: [{ id: "srv_here", name: "This PC", endpoints: ["http://127.0.0.1:9"], headers: {}, token: "t", serverKey: "k", fingerprint: "1111 2222", deviceName: "App" }], active: "srv_here" };
          case "plugin:event|listen": (window.__events[args.event] ||= []).push(args.handler); return ++n;
          case "local_server_recovery": return ${JSON.stringify(WHY)};
          case "local_server_resume":
            if (!window.__resumes) { window.__resumes = 1; throw "Tessera's server on this computer didn't start again (the port is in use)."; }
            return null;
          default: return null;
        }
      },
    };
    window.__emit = (event, payload) => (window.__events[event] || []).forEach((h) => cbs[h]?.({ event, id: 0, payload }));
  })()`;
  for (const [w, h, theme] of [
    [1280, 860, "light"],
    [344, 780, "dark"],
  ]) {
    console.log(`— desktop app: the local server didn't start again (${w}px, ${theme})`);
    const p = await device();
    await p.viewport(w, h);
    await p.send("Page.addScriptToEvaluateOnNewDocument", { source: recoveryShell });
    await p.goto(APP, 1500);
    await p.theme(theme);
    await p.waitFor(`document.querySelector('.connect-recovery')`, 8000).catch(() => {});
    await sleep(300);
    check(await shown(p, ".connect-screen .connect-recovery"), `${w}px: the connect screen says the server here didn't start again`);
    const said = await text(p, ".connect-recovery .conn-error");
    check(said === WHY, "…why, and where its log is", said);
    check(await noSideScroll(p, ".connect-card"), `${w}px: nothing sticks out sideways`);
    await p.shot(`${SHOTS}/connect-recovery-${w}-${theme}.png`);
    await p.clickText(".connect-recovery button", "Start it again");
    await p.waitFor(`/port is in use/.test(document.querySelector('.connect-recovery .conn-error')?.textContent ?? '')`, 4000).catch(() => {});
    check(/port is in use/.test(await text(p, ".connect-recovery .conn-error")), "“Start it again” that fails says why it still didn't", await text(p, ".connect-recovery .conn-error"));
    await p.clickText(".connect-recovery button", "Start it again");
    await p.waitFor(`!document.querySelector('.connect-recovery')`, 4000).catch(() => {});
    check(!(await shown(p, ".connect-recovery")), "…and once it starts, the message goes");
    check((await p.eval(`window.__calls.filter((c) => c === 'local_server_resume').length`)) === 2, "…each press tried once");
    await p.eval(`window.__emit('tessera://local-server-recovery', ${JSON.stringify("It didn't start again (from the app).")})`);
    await sleep(200);
    check(/from the app/.test(await text(p, ".connect-recovery .conn-error")), "a failure the app reports later shows too");
    await p.eval(`window.__emit('tessera://local-server-recovery', null)`);
    await sleep(200);
    check(!(await shown(p, ".connect-recovery")), "…and goes when the app says it started");
    check(!p.errors.length, `no page errors (local server recovery, ${w}px)`, p.errors);
    await p.close();
  }
  c.close();
  finish();
});
