// Signing in to a Claude plan from the app (components/signin/Claude.tsx), at the sizes people hold: on a first run
// with nothing installed two presses lead to Anthropic's page, and what that page gives goes into Claude Code's own
// terminal. Tessera has no field for it. Then every way it can go otherwise (a wrong code, no internet, given up, the
// app closed in the middle, done on another device, a server that can't), the same in Settings and right in a chat
// whose sign-in ended, whose message then goes out again by itself, once. A server from before keeps today's words.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const PAGE = /^https:\/\/claude\.ai\/oauth\/authorize\?code=true&client_id=made-up-for-tests.*&state=not-a-real-state$/;
const CODE = "made-up#code";
const text = (p, sel) => p.eval(`document.querySelector(${JSON.stringify(sel)})?.textContent.trim() ?? ''`);
const buttons = (p, sel = ".signin") => p.eval(`[...document.querySelectorAll(${JSON.stringify(sel + " button")})].filter((b) => b.getClientRects().length).map((b) => (b.disabled ? '-' : '') + (b.textContent.trim() || b.getAttribute('aria-label')))`);
/** What the terminal shows, as text. */
const screen = (p) => p.eval(`[...document.querySelectorAll('.signin .xterm-rows > div')].map((r) => r.textContent.replace(/\\u00a0/g, ' ')).join('\\n')`);
const says = async (p, want, ms = 8000) => {
  await p.waitFor(`${want}.test(document.querySelector('.signin-now')?.textContent ?? '')`, ms).catch(() => {});
  return text(p, ".signin-now");
};
const setup = (q) => mock(`/__mock/claude-setup?${q}`).then((r) => (r?.json ? r.json() : r));
const press = async (p, sel, label) => (await p.waitFor(`[...document.querySelectorAll(${JSON.stringify(sel)})].some((b) => b.textContent.trim() === ${JSON.stringify(label)} && !b.disabled)`, 8000), p.clickText(sel, label));
/** Nothing sticks out sideways, and every button is one a finger hits (on touch). */
const fits = (p, touch) => p.eval(`(() => {
  const bad = [];
  if (document.documentElement.scrollWidth > innerWidth + 1) bad.push('page ' + document.documentElement.scrollWidth);
  for (const e of document.querySelectorAll('.signin, .signin *')) {
    const r = e.getBoundingClientRect();
    if (r.width && r.right > innerWidth + 1 && !e.closest('.claude-cmd code, .xterm')) bad.push(e.tagName + '.' + e.className);
    if (${touch} && e.matches('button') && r.width && r.height < 43.5) bad.push(e.textContent + ' ' + r.height);
  }
  return bad;
})()`);
/** The pages opened, instead of a real window; and a clipboard that can or can't be read. */
const watch = (p, clip) => p.eval(`(() => {
  window.__opened = []; window.open = (u) => (window.__opened.push(u), null);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText: () => ${clip === null ? "Promise.reject(new DOMException('no', 'NotAllowedError'))" : `Promise.resolve(${JSON.stringify(clip)})`}, writeText: (t) => (window.__copied = t, Promise.resolve()) } });
})()`);

run(async () => {
  let c = await wsClient("signin-suite");
  const status = async () => (await c.rpc("setup_status")).result;

  // ── a first run, nothing installed: the whole way, at every size ──
  for (const [w, h, touch, theme] of [
    [344, 882, true, "dark"],
    [412, 915, true, "light"],
    [693, 769, true, "dark"],
    [769, 693, true, "light"],
    [1316, 822, true, "dark"],
    [1440, 900, false, "light"],
  ]) {
    const at = `${w}x${h} ${theme}`;
    console.log(`— first run, ${at}`);
    await mock("/__mock/reset?fresh=1&unconfigured=1");
    await mock("/__mock/claude-code?state=missing");
    await setup("install=slow");
    const p = await device();
    await p.viewport(w, h, touch, touch ? 2 : 1);
    await signIn(p, `Sign-in ${w}`);
    await p.theme(theme);
    await p.waitFor(`document.querySelector('.setup-wizard .ai-claude .btn')`, 10000);
    await watch(p, null);
    const shot = (name) => p.shot(`${SHOTS}/signin-${w}-${theme}-${name}.png`);
    check((await buttons(p, ".ai-claude")).join() === "Sign in", `${at}: Claude has one button, “Sign in”`, await buttons(p, ".ai-claude"));
    await press(p, ".ai-claude .btn", "Sign in");
    await press(p, ".signin .btn", "Install Claude Code").catch(() => {});
    check(/Installing Claude Code/.test(await says(p, /Installing/)), `${at}: the first press installs it`, await text(p, ".signin-now"));
    await p.waitFor(`/Setting up Claude Code/.test(document.querySelector('.signin .xterm-rows')?.textContent.replace(/\\u00a0/g, ' ') ?? '')`, 15000).catch(() => {});
    check(/Setting up Claude Code/.test(await screen(p)), `${at}: …and shows that program's own words`, await screen(p));
    check(!(await fits(p, touch)).length, `${at}: …everything fits`, await fits(p, touch));
    await shot("1-installing");
    await setup("go=1");
    // It goes on by itself: signing in was what the person asked for.
    await p.waitFor(`[...document.querySelectorAll('.signin .btn')].some((b) => b.textContent.trim() === 'Open sign-in page' && !b.disabled)`, 15000).catch(() => {});
    const offered = await buttons(p);
    check(offered.includes("Open sign-in page") && offered.includes("Paste code"), `${at}: then the sign-in follows by itself`, offered);
    await p.waitFor(`/Paste code here if prompted >/.test(document.querySelector('.signin .xterm-rows')?.textContent.replace(/\\u00a0/g, ' ') ?? '')`, 15000).catch(() => {});
    check(/Paste code here if prompted >/.test(await screen(p)), `${at}: …with Claude Code's own screen`, await screen(p));
    check(!offered.includes("Up"), `${at}: …and no keys while it asks for nothing but the code`, offered);
    check((await p.eval(`document.querySelectorAll('.signin input, .signin textarea:not(.xterm-helper-textarea)').length`)) === 0, `${at}: Tessera has no field of its own`);
    check(!(await fits(p, touch)).length, `${at}: …everything fits`, await fits(p, touch));
    await shot("2-page");
    await press(p, ".signin .btn", "Open sign-in page");
    const opened = await p.eval(`window.__opened`);
    check(opened.length === 1 && PAGE.test(opened[0]), `${at}: the second press opens Anthropic's page here`, opened);
    check(/^Waiting for you to finish in the browser$/.test(await says(p, /Waiting/)), `${at}: …and it says what it waits for`, await text(p, ".signin-now"));

    if (touch) {
      // The clipboard can't be read (an Android app's view): the terminal's own input takes the system's Paste.
      await press(p, ".signin .btn", "Paste code");
      await p.waitFor(`document.querySelector('.signin-term.boxed')`, 4000).catch(() => {});
      await p.viewport(w, Math.round(h * 0.52), touch, 2);
      await sleep(700);
      const seen = await p.eval(`(() => { const e = document.querySelector('.signin .xterm-helper-textarea'), r = e.getBoundingClientRect(), t = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return { top: r.top, bottom: r.bottom, h: r.height, inside: innerHeight, hit: t === e, focus: document.activeElement === e, op: getComputedStyle(e).opacity }; })()`);
      check(seen.top >= 0 && seen.bottom <= seen.inside && seen.h >= 44 && seen.hit && seen.focus && seen.op === "1", `${at}: with the keyboard open, the terminal's own box stands ready for the system's Paste`, seen);
      const how = await p.eval(`(() => { const e = document.querySelector('.signin-now'), r = e.getBoundingClientRect(); return { says: e.textContent, top: r.top, bottom: r.bottom, inside: innerHeight }; })()`);
      check(/choose Paste/.test(how.says) && how.top >= 0 && how.bottom <= how.inside, `${at}: …and says how, above the keyboard`, how);
      await shot("3-keyboard");
      await p.eval(`(() => { const e = document.querySelector('.signin .xterm-helper-textarea'), d = new DataTransfer(); d.setData('text/plain', ${JSON.stringify(CODE)}); e.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })); })()`);
      await p.waitFor(`!document.querySelector('.setup-wizard')`, 8000).catch(() => {});
      await p.viewport(w, h, touch, 2);
    } else {
      await watch(p, CODE);
      await press(p, ".signin .btn", "Paste code");
      await p.waitFor(`!document.querySelector('.setup-wizard')`, 8000).catch(() => {});
    }
    check(!(await p.eval(`!!document.querySelector('.setup-wizard')`)) && (await status()).default_model?.provider === "claude-code", `${at}: signed in: straight into the chat, and Claude answers`, await status());
    await sleep(500);
    await shot("4-chat");
    const ran = (await setup("")).ran;
    check(ran.join() === "install claude-code,sign_in claude-code", `${at}: two programs ran, each once`, ran);
    await p.close();
  }

  // ── what else can happen, on a phone ──
  console.log("— every other way it can go");
  await mock("/__mock/reset?fresh=1&unconfigured=1");
  await mock("/__mock/claude-code?state=signed_out");
  const p = await device();
  await p.viewport(412, 915, true, 2);
  await signIn(p, "Phone");
  await p.theme("dark");
  const wizard = async () => {
    await p.waitFor(`document.querySelector('.setup-wizard .ai-claude .btn')`, 10000);
    await watch(p, "half-a-code");
  };
  const shot = (name) => p.shot(`${SHOTS}/signin-way-${name}.png`);
  await wizard();
  await press(p, ".ai-claude .btn", "Sign in");
  await press(p, ".signin .btn", "Open sign-in page");
  check((await setup("")).ran.join() === "sign_in claude-code", "installed already: one press starts the sign-in, the next opens the page", await setup(""));
  await press(p, ".signin .btn", "Paste code");
  await p.waitFor(`/full code/.test(document.querySelector('.signin .xterm-rows')?.textContent.replace(/\\u00a0/g, ' ') ?? '')`, 6000).catch(() => {});
  check(/doesn't look like the full code/.test((await screen(p)).replace(/\n/g, "")) && (await buttons(p)).includes("Paste code"), "a wrong code: Claude Code says so itself, and asks again", await screen(p));
  await shot("wrong-code");

  // The phone closes the app while its browser is open: the same sign-in is there again.
  await p.reload(1200);
  await wizard();
  await p.waitFor(`[...document.querySelectorAll('.signin .btn')].some((b) => b.textContent.trim() === 'Open sign-in page' && !b.disabled)`, 10000).catch(() => {});
  check(/full code/.test((await screen(p)).replace(/\n/g, "")) && (await setup("")).ran.length === 1, "the app closed and opened again: the same sign-in, its screen as it was", [await screen(p), await setup("")]);

  // The connection goes, and goes again just as it asks for its terminal: that is no end.
  await mock("/__mock/drop?again=1");
  c = await wsClient("signin-suite"); // (dropped too)
  await sleep(4000);
  check((await buttons(p)).includes("Paste code") && !/lost/i.test(await text(p, ".signin-now")) && (await setup("")).ran.length === 1, "a connection that breaks off twice: the same sign-in goes on", [await text(p, ".signin-now"), await buttons(p)]);

  // Another device takes it over: this one says so, and doesn't fight for it.
  const other = await device();
  await other.viewport(1440, 900);
  await signIn(other, "Laptop");
  await other.waitFor(`document.querySelector('.setup-wizard .ai-claude .btn')`, 10000);
  await press(other, ".ai-claude .btn", "Sign in");
  check((await says(p, /another device/)) === "Continued on another device.", "taken over: “Continued on another device.”", await text(p, ".signin-now"));
  check((await buttons(p)).includes("Try again"), "…with a way to take it back", await buttons(p));
  await sleep(400);
  await shot("elsewhere");
  // Finished there: this one goes on as well, with nothing pressed.
  await watch(other, CODE);
  await press(other, ".signin .btn", "Paste code");
  await p.waitFor(`!document.querySelector('.signin')`, 8000).catch(() => {});
  check(!(await p.eval(`!!document.querySelector('.signin')`)), "signed in on the other device: this one notices by itself", await text(p, ".ai-claude"));
  await other.close();

  // It ends without a sign-in: its last words stay, and it can be tried again.
  await mock("/__mock/reset?fresh=1&unconfigured=1");
  await mock("/__mock/claude-code?state=signed_out");
  await setup("mode=offline");
  await p.reload(1200);
  await wizard();
  await press(p, ".ai-claude .btn", "Sign in");
  check((await says(p, /aren’t signed in/)) === "You aren’t signed in yet.", "no internet there: it isn't signed in", await text(p, ".signin-now"));
  check(/Check your internet connection/.test((await screen(p)).replace(/\n/g, "")) && (await buttons(p)).includes("Try again") && !(await buttons(p)).includes("Paste code"), "…Claude Code's reason stays readable, with “Try again”", [await screen(p), await buttons(p)]);
  await shot("no-internet");
  await setup("mode=asks");
  await press(p, ".signin .btn", "Try again");
  await p.waitFor(`/Which organization/.test(document.querySelector('.signin .xterm-rows')?.textContent.replace(/\\u00a0/g, ' ') ?? '')`, 8000).catch(() => {});
  check((await buttons(p)).includes("-Open sign-in page"), "a question first: the page can't be opened before there is one", await buttons(p));
  await shot("question");
  await press(p, ".signin .btn", "Enter");
  await p.waitFor(`[...document.querySelectorAll('.signin .btn')].some((b) => b.textContent.trim() === 'Open sign-in page' && !b.disabled)`, 8000).catch(() => {});
  check(!(await buttons(p)).includes("-Open sign-in page"), "…answered with the keys under it, and it goes on", await buttons(p));
  await press(p, ".ai-claude .btn", "Close");
  await sleep(500);
  check(!(await setup("")).open, "closed: the program it showed has ended", await setup(""));

  // An older Claude Code breaks the address itself: it is put together again.
  await setup("mode=plain");
  await press(p, ".ai-claude .btn", "Sign in");
  await press(p, ".signin .btn", "Open sign-in page");
  const plain = await p.eval(`window.__opened.at(-1)`);
  check(PAGE.test(plain), "an address broken over many lines opens whole", plain);
  await press(p, ".ai-claude .btn", "Close");
  // The browser on the server did it all: no code is asked for.
  await setup("mode=at-once");
  await press(p, ".ai-claude .btn", "Sign in");
  await p.waitFor(`!document.querySelector('.setup-wizard')`, 8000).catch(() => {});
  check((await status()).default_model?.provider === "claude-code", "finished in the server's own browser: it goes on by itself", await status());

  // The installer fails; the server can't do it at all; too old; by hand; a server from before.
  await mock("/__mock/reset?fresh=1&unconfigured=1");
  await mock("/__mock/claude-code?state=missing");
  await setup("install=fails");
  await p.reload(1200);
  await wizard();
  await press(p, ".ai-claude .btn", "Sign in");
  await press(p, ".signin .btn", "Install Claude Code");
  check((await says(p, /wasn’t installed/)) === "Claude Code wasn’t installed.", "an installer that fails: it says so", await text(p, ".signin-now"));
  check((await buttons(p)).includes("Try again"), "…and can be tried again", await buttons(p));
  await shot("install-failed");
  await press(p, ".signin button", "Do it by hand");
  check((await text(p, ".signin .claude-cmd code")) === "curl -fsSL https://claude.ai/install.sh | bash", "by hand, one step deeper: Anthropic's own command", await text(p, ".signin .claude-cmd code"));
  await p.click(".signin .claude-cmd button");
  check((await p.eval(`window.__copied`)) === "curl -fsSL https://claude.ai/install.sh | bash", "…to copy");
  await shot("by-hand");
  await press(p, ".ai-claude .btn", "Close");
  await setup("blocked=The program curl is missing there, which Anthropic's installer needs.");
  await press(p, ".ai-claude .btn", "Sign in");
  await p.waitFor(`/curl is missing/.test(document.querySelector('.signin-now')?.textContent ?? '')`, 6000).catch(() => {});
  let b = await buttons(p);
  check(/curl is missing/.test(await text(p, ".signin-now")) && b.some((x) => /Anthropic’s instructions/.test(x)) && b.includes("Check again") && !b.includes("Install Claude Code"), "a server that can't: why, and Anthropic's instructions", b);
  check(!(await fits(p, true)).length, "…and it fits", await fits(p, true));
  await shot("blocked");
  await press(p, ".ai-claude .btn", "Close");
  await setup("blocked=&too_old=1&install=well");
  await mock("/__mock/claude-code?state=signed_out");
  await press(p, ".ai-claude .btn", "Sign in");
  await press(p, ".signin .btn", "Update Claude Code");
  await p.waitFor(`[...document.querySelectorAll('.signin .btn')].some((b) => b.textContent.trim() === 'Open sign-in page' && !b.disabled)`, 8000).catch(() => {});
  check((await setup("")).ran.slice(-2).join() === "update claude-code,sign_in claude-code", "one too old to sign in with is updated first, then goes on", await setup(""));
  await press(p, ".ai-claude .btn", "Close");
  await setup("old=1");
  await press(p, ".ai-claude .btn", "Sign in");
  await p.waitFor(`/workshop/.test(document.querySelector('.signin')?.textContent ?? '')`, 6000).catch(() => {});
  b = await buttons(p);
  check(/Sign in by running claude auth login once/.test(await text(p, ".signin")) && b.join() === "Check again", "a server from before: its own words, and “Check again”", [await text(p, ".signin"), b]);
  await press(p, ".signin .btn", "Check again");
  check(/not signed in with a plan yet/.test(await says(p, /not signed in/)), "…which says what it found", await text(p, ".signin-now"));
  await shot("old-server");
  await p.close();

  // ── Settings → Models, and a chat whose sign-in ended ──
  for (const [w, h, touch, theme] of [
    [344, 882, true, "light"],
    [1440, 900, false, "dark"],
  ]) {
    const at = `${w}x${h} ${theme}`;
    console.log(`— Settings and a chat, ${at}`);
    await mock("/__mock/reset");
    await mock("/__mock/claude-code?state=signed_out");
    const q = await device();
    await q.viewport(w, h, touch, touch ? 2 : 1);
    await signIn(q, `Settings ${w}`);
    await q.theme(theme);
    await watch(q, CODE);
    const card = `[...document.querySelectorAll('.provider')].find((x) => /^Claude \\(your subscription\\)$/.test(x.querySelector('.provider-name')?.textContent ?? ''))`;
    const cardPress = (label) => q.waitFor(`[...(${card})?.querySelectorAll('button') ?? []].some((x) => x.textContent.trim() === ${JSON.stringify(label)} && !x.disabled)`, 8000).then(() => q.eval(`[...(${card}).querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)}).click()`));

    // The chat: its message failed because the sign-in ended.
    const chat = (await c.rpc("create_session", { model: { provider: "claude-code", model: "opus" }, title: "Plan the garden" })).result.id;
    await q.eval(`__mod('lib/workspace.ts').then((m) => m.openSession(${JSON.stringify(chat)}, { pane: m.workspace.focused() }))`);
    await c.rpc("send", { session_id: chat, content: [{ type: "text", text: "Which herbs grow in the shade?" }] });
    await q.waitFor(`document.querySelector('.failed .turn-help')`, 10000).catch(() => {});
    const line = await q.eval(`document.querySelector('.failed .notice')?.textContent.trim() ?? ''`);
    check(line === "Your Claude sign-in ended.", `${at}: the chat says its sign-in ended`, line);
    check((await buttons(q, ".failed .turn-help")).join() === "Sign in,Use another model", `${at}: …with “Sign in” right there`, await buttons(q, ".failed .turn-help"));
    const alarm = await q.eval(`getComputedStyle(document.querySelector('.failed .notice')).color`);
    await q.shot(`${SHOTS}/signin-chat-${w}-${theme}-1.png`);
    await press(q, ".failed .turn-help .btn", "Sign in");
    await press(q, ".failed .signin .btn", "Open sign-in page");
    check(!(await fits(q, touch)).length, `${at}: …the same panel in the chat, and it fits`, await fits(q, touch));
    await sleep(400);
    await q.shot(`${SHOTS}/signin-chat-${w}-${theme}-2.png`);
    await press(q, ".failed .signin .btn", "Paste code");
    const users = async () => (await c.rpc("get_session", { session_id: chat })).result.entries.filter((e) => e.kind === "user");
    await q.waitFor(`!document.querySelector('.signin')`, 8000).catch(() => {});
    await sleep(1500);
    const sent = await users();
    check(sent.length === 2 && sent[1].author === "harness", `${at}: signed in: the message goes out again by itself, once`, sent);
    const past = await q.eval(`(() => { const n = document.querySelector('.failed .notice'); return n && getComputedStyle(n).color; })()`);
    check(!!past && past !== alarm, `${at}: …and the old line is no alarm any more`, [alarm, past]);
    await q.shot(`${SHOTS}/signin-chat-${w}-${theme}-3.png`);

    // Settings: the card of the plan.
    await mock("/__mock/claude-code?state=signed_out");
    await q.eval(`__mod('lib/ui.ts').then((m) => m.openSettings('providers'))`);
    await q.waitFor(card, 10000);
    await cardPress("Sign in");
    await press(q, ".provider .signin .btn", "Open sign-in page");
    check(!(await fits(q, touch)).length, `${at}: Settings: the same panel in the plan's card, and it fits`, await fits(q, touch));
    await sleep(300);
    await q.eval(`(${card}).scrollIntoView({ block: 'center' })`);
    await sleep(200);
    await q.shot(`${SHOTS}/signin-settings-${w}-${theme}.png`);
    await press(q, ".provider .signin .btn", "Paste code");
    await q.waitFor(`/Signed in/.test((${card})?.textContent ?? '') && !document.querySelector('.signin')`, 8000).catch(() => {});
    check(await q.eval(`/Signed in/.test((${card})?.textContent ?? '') && !document.querySelector('.signin')`), `${at}: …done: signed in`, await q.eval(`(${card})?.textContent`));
    // It ends in three days: said quietly, and renewed before it does.
    await setup(`ends_at=${Date.now() + 3 * 86400000}`);
    await q.eval(`__mod('lib/ui.ts').then(async (m) => { m.setSettingsTab(null); m.openSettings('general'); await new Promise((r) => setTimeout(r, 500)); m.openSettings('providers'); })`);
    await q.waitFor(`/This sign-in ends (Mon|Tue|Wed|Thu|Fri|Sat|Sun)\\./.test((${card})?.textContent ?? '')`, 8000).catch(() => {});
    check(await q.eval(`/This sign-in ends (Mon|Tue|Wed|Thu|Fri|Sat|Sun)\\./.test((${card})?.textContent ?? '')`), `${at}: a sign-in that ends soon says when`, await q.eval(`(${card})?.textContent`));
    await cardPress("Sign in");
    await press(q, ".provider .signin .btn", "Paste code");
    await sleep(800);
    check((await setup("")).ran.at(-1) === "sign_in claude-code" && !(await q.eval(`!!document.querySelector('.signin')`)), `${at}: …and is renewed there`, await setup(""));
    // A second plan: its own sign-in follows its name.
    await setup("ends_at=0");
    await q.waitFor(`document.querySelector('.models-connected .setting-head .btn')`, 15000);
    await q.eval(`document.querySelector('.models-connected .setting-head .btn[aria-expanded="false"]')?.click()`);
    await q.waitFor(`document.querySelectorAll('.connect-card-btn').length >= 3`, 15000);
    await q.clickText(".connect-card-btn", "Another Claude account");
    await q.waitFor(`document.querySelector('.account-form input')`, 6000);
    await q.click(".account-form input");
    await q.type("Second");
    await q.clickText(".account-form button", "Add account");
    await press(q, ".models-connect .signin .btn", "Paste code");
    await q.waitFor(`[...document.querySelectorAll('.provider')].some((x) => /Claude \\(Second\\)/.test(x.textContent) && /Signed in/.test(x.textContent))`, 8000).catch(() => {});
    const ran = (await setup("")).ran.at(-1);
    check(ran === "sign_in claude-code-second" && (await q.eval(`[...document.querySelectorAll('.provider')].some((x) => /Claude \\(Second\\)/.test(x.textContent) && /Signed in/.test(x.textContent))`)), `${at}: a second plan signs in on its own`, ran);
    await q.close();
  }
  finish();
});
