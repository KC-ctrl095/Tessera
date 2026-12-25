// A Windows that hasn't let AI run programs (Tessera Guard is missing): asked where it is needed and nowhere else, in
// plain words and with one press. In the app on that computer: before Claude is installed, under an answer whose
// commands were refused, after a chat with Claude that couldn't start. On a phone the same places say where to press,
// and go on once it was done there. Said no to, it can be asked again.
import { APP, MOCK, SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";
import { source } from "./update-shell.mjs";

const HERE = "Windows has to let AI run programs on this computer. It asks once.";
const setup = (q) => mock(`/__mock/claude-setup?${q}`).then((r) => (r?.json ? r.json() : r));
const says = (p) => p.eval(`[...document.querySelectorAll('.signin-allow .signin-now')].map((e) => e.innerText.trim()).join(' | ')`);
const buttons = (p, sel) => p.eval(`[...document.querySelectorAll(${JSON.stringify(sel + " button")})].filter((b) => b.getClientRects().length && !b.disabled).map((b) => b.innerText.trim())`);
const until = (p, js, ms = 10000) => p.waitFor(js, ms).then(() => true, () => false);
const has = (sel, label) => `[...document.querySelectorAll(${JSON.stringify(sel)})].some((b) => b.textContent.trim() === ${JSON.stringify(label)} && !b.disabled && b.getClientRects().length)`;
const press = async (p, sel, label) => (await p.waitFor(has(sel, label), 10000), p.clickText(sel, label));
/** No path through the settings and none of our own words for it. */
const plain = async (p, scope, at) => {
  const words = await p.eval(`document.querySelector(${JSON.stringify(scope)})?.innerText ?? ''`);
  check(words && !/Guard|Settings|administrator|service|spawn|start shell/i.test(words), `${at}: …in words nobody has to look up`, words);
};
const fits = (p, touch) => p.eval(`(() => {
  const bad = document.documentElement.scrollWidth > innerWidth + 1 ? ['page'] : [];
  for (const e of document.querySelectorAll('.signin-allow, .signin-allow *')) {
    const r = e.getBoundingClientRect();
    if (r.width && r.right > innerWidth + 1) bad.push(e.className);
    if (${touch} && e.matches('button') && r.width && r.height < 43.5) bad.push(e.textContent + ' ' + r.height);
  }
  return bad;
})()`);

/** The app on that computer. Windows' own question is answered by `__answer(true | false)`. */
async function app(name) {
  const { token } = await (await fetch(MOCK + "/api/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "123456", device_name: name }) })).json();
  const p = await device();
  await p.viewport(1440, 900);
  const native = `
    Object.defineProperty(Navigator.prototype, "platform", { get: () => "Win32" });
    window.__asked = 0;
    const there = { node: null, appServer: "office-pc", serverHere: true };
    window.__shell.more = {
      this_computer_status: () => there,
      async this_computer_guard_install() {
        window.__asked++;
        const yes = await new Promise((r) => (window.__answer = r));
        if (!yes) throw "it wasn't approved in Windows' administrator prompt";
        await fetch("${MOCK}/__mock/claude-setup?guard=", { method: "POST" });
        return there;
      },
    };`;
  await p.send("Page.addScriptToEvaluateOnNewDocument", { source: source(token, { version: "0.3.0", platform: "windows-x86_64-desktop", way: "setup", brings_server: true }, {}) + native });
  await p.goto(APP, 600);
  return p;
}
async function phone(name, w, h, theme) {
  const p = await device();
  await p.viewport(w, h, true, 2);
  await signIn(p, name);
  await p.theme(theme);
  return p;
}
const openChat = (p, id) => p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession(${JSON.stringify(id)}, { pane: m.workspace.focused() }))`);

run(async () => {
  let c = await wsClient("windows-allow");
  const make = async (title, model) => (await c.rpc("create_session", { title, permission: "auto", ...(model ? { model } : {}) })).result.id;
  const users = async (id) => (await c.rpc("get_session", { session_id: id })).result.entries.filter((e) => e.kind === "user");

  for (const theme of ["dark", "light"]) {
    // ── the first run, in the app ──
    console.log(`— first run in the app, ${theme}`);
    await mock("/__mock/reset?fresh=1&unconfigured=1");
    await mock("/__mock/claude-code?state=missing");
    await setup("guard=office-pc&install=slow");
    let p = await app(`App ${theme}`);
    await p.theme(theme);
    await p.waitFor(`document.querySelector('.setup-wizard .ai-claude .btn')`, 15000);
    await sleep(600);
    check((await says(p)) === "" && (await p.eval(`window.__asked`)) === 0, `${theme}: who doesn't choose Claude is asked nothing`, await says(p));
    await press(p, ".ai-claude .btn", "Sign in");
    await until(p, has(".ai-claude .btn", "Allow"));
    check((await says(p)) === HERE && (await buttons(p, ".ai-claude .signin")).join() === "Allow", `${theme}: Claude chosen: one sentence and one button`, [await says(p), await buttons(p, ".ai-claude .signin")]);
    await plain(p, ".ai-claude", theme);
    check(!(await setup("")).ran.length, `${theme}: …before anything is installed`);
    await p.shot(`${SHOTS}/allow-app-${theme}-1.png`);
    await press(p, ".ai-claude .btn", "Allow");
    check(await until(p, `/Windows is asking you/.test(document.querySelector('.signin-allow')?.innerText)`) && !(await buttons(p, ".signin-allow")).length, `${theme}: while Windows asks it says so`, await says(p));
    await p.shot(`${SHOTS}/allow-app-${theme}-2.png`);
    await p.eval(`window.__answer(false)`);
    check(await until(p, has(".signin-allow .btn", "Try again")) && (await says(p)) === "Windows didn’t get your permission.", `${theme}: said no: that, and it can be asked again`, await says(p));
    await plain(p, ".ai-claude", theme);
    await p.shot(`${SHOTS}/allow-app-${theme}-3.png`);
    await press(p, ".signin-allow .btn", "Try again");
    await until(p, `window.__asked === 2`);
    await p.eval(`window.__answer(true)`);
    check(await until(p, `/Installing Claude Code/.test(document.querySelector('.signin-now')?.innerText)`) && !(await p.eval(`!!document.querySelector('.signin-allow')`)), `${theme}: allowed: Claude Code installs without another press`, await p.eval(`document.querySelector('.ai-claude')?.innerText`));
    for (let n = 0; n < 40 && !(await setup("")).ran.length; n++) await sleep(100);
    check((await setup("")).ran.join() === "install claude-code", `${theme}: …once`, (await setup("")).ran);
    await setup("go=1");
    check(await until(p, has(".signin .btn", "Open sign-in page"), 15000), `${theme}: …and the sign-in follows`);
    await p.close();

    // ── signed in to Claude already (from a terminal): the same question, not an error in the first chat ──
    await mock("/__mock/reset?fresh=1&unconfigured=1");
    await mock("/__mock/claude-code?state=ready");
    await setup("guard=office-pc");
    p = await app(`Ready ${theme}`);
    await p.theme(theme);
    // (With an AI there this page doesn't open by itself any more.)
    await p.waitFor(`document.querySelector('.workspace')`, 15000);
    await p.eval(`__mod('lib/ui.ts').then((m) => m.openSetup())`);
    await press(p, ".ai-claude .btn", "Use");
    await press(p, ".ai-claude .btn", "Allow");
    await until(p, `window.__asked === 1`);
    await p.eval(`window.__answer(true)`);
    check(await until(p, `!document.querySelector('.setup-wizard')`, 15000), `${theme}: signed in already: allowed, it is used at once`);
    await p.close();

    // ── a chat, in the app ──
    console.log(`— chats, ${theme}`);
    await mock("/__mock/reset");
    await mock("/__mock/claude-code?state=ready");
    await setup("guard=office-pc");
    p = await app(`Chats ${theme}`);
    await p.theme(theme);
    await p.waitFor(`document.querySelector('.workspace')`, 20000);
    c = await wsClient("windows-allow");
    const chat = await make("Tidy the downloads");
    await openChat(p, chat);
    await c.rpc("send", { session_id: chat, content: [{ type: "text", text: "Please sort my downloads" }] });
    await until(p, has(".item-foot .btn", "Allow"), 15000);
    check((await p.eval(`document.querySelectorAll('.signin-allow').length`)) === 1 && (await says(p)) === HERE, `${theme}: two commands refused: asked once, under the answer`, await says(p));
    await p.shot(`${SHOTS}/allow-chat-${theme}-1.png`);
    await p.eval(`document.querySelector('.turn-fold-head').click()`);
    await until(p, `document.querySelectorAll('.step-words').length > 1`);
    await sleep(500);
    await p.eval(`[...document.querySelectorAll('.tool-head, .tool-card button')].forEach((e) => e.getAttribute('aria-expanded') === 'false' && e.click())`);
    await sleep(500);
    await plain(p, ".pane.focused .transcript", `${theme}: the steps, opened`);
    await p.shot(`${SHOTS}/allow-chat-${theme}-2.png`);
    // The same chat on a phone, meanwhile.
    const ph = await phone(`Phone ${theme}`, 412, 915, theme);
    await openChat(ph, chat);
    await until(ph, `document.querySelector('.signin-allow')`);
    check((await says(ph)) === "Windows has to let AI run programs on office-pc once. Open this chat in Tessera there and press Allow." && !(await buttons(ph, ".signin-allow")).length, `${theme}: the phone says where to press it`, await says(ph));
    await sleep(300);
    await ph.shot(`${SHOTS}/allow-chat-phone-${theme}-1.png`);
    await ph.viewport(693, 769, true, 2);
    await sleep(600);
    check(!(await fits(ph, true)).length, `${theme}: …unfolded too`, await fits(ph, true));
    await ph.shot(`${SHOTS}/allow-chat-fold-${theme}-1.png`);
    await ph.viewport(412, 915, true, 2);
    await sleep(300);
    await press(p, ".item-foot .btn", "Allow");
    await until(p, `window.__asked === 1`);
    await p.eval(`window.__answer(true)`);
    check(await until(p, has(".item-foot .signin-allow .btn", "Try again")), `${theme}: allowed: “Try again” is there`, await says(p));
    check(await until(ph, has(".item-foot .signin-allow .btn", "Try again")), `${theme}: …on the phone too, by itself`, await says(ph));
    check(!(await fits(ph, true)).length, `${theme}: …and it fits`, await fits(ph, true));
    await p.shot(`${SHOTS}/allow-chat-${theme}-3.png`);
    await press(ph, ".item-foot .signin-allow .btn", "Try again");
    await until(p, `!document.querySelector('.signin-allow')`);
    await sleep(2500);
    check((await users(chat)).length === 2 && !(await p.eval(`!!document.querySelector('.signin-allow')`)), `${theme}: …and it goes on, with nothing left to press`, (await users(chat)).length);

    // Claude itself couldn't start.
    await setup("guard=office-pc");
    const garden = await make("Plan the garden", { provider: "claude-code", model: "opus" });
    await openChat(p, garden);
    await openChat(ph, garden);
    await c.rpc("send", { session_id: garden, content: [{ type: "text", text: "Which herbs grow in the shade?" }] });
    await until(p, has(".failed .btn", "Allow"), 15000);
    check((await p.eval(`document.querySelector('.failed .notice')?.innerText.trim()`)) === "Windows didn’t let Claude start." && (await buttons(p, ".failed .signin-allow")).join() === "Allow,Use another model", `${theme}: a chat with Claude: why, and the same button`, await p.eval(`document.querySelector('.failed')?.innerText`));
    await plain(p, ".failed", theme);
    await p.shot(`${SHOTS}/allow-claude-${theme}-1.png`);
    await until(ph, `document.querySelector('.failed .signin-allow')`);
    check((await buttons(ph, ".failed .signin-allow")).join() === "Use another model" && !(await fits(ph, true)).length, `${theme}: …the phone says where`, [await buttons(ph, ".failed .signin-allow"), await fits(ph, true)]);
    await ph.shot(`${SHOTS}/allow-claude-phone-${theme}-1.png`);
    await press(p, ".failed .btn", "Allow");
    await until(p, `window.__asked === 2`);
    await p.eval(`window.__answer(true)`);
    await sleep(6000);
    const sent = await users(garden);
    check(sent.length === 2 && sent[1].author === "harness", `${theme}: allowed: the message goes out again by itself, once, though two devices waited`, sent.map((e) => e.author));
    await ph.close();
    await p.close();
  }

  // ── the Claude panel away from that computer, at the sizes people hold ──
  for (const [w, h, theme] of [[344, 882, "dark"], [412, 915, "dark"], [412, 915, "light"], [693, 769, "dark"], [769, 693, "light"]]) {
    const at = `${w}x${h} ${theme}`;
    console.log(`— another device, ${at}`);
    await mock("/__mock/reset?fresh=1&unconfigured=1");
    await mock("/__mock/claude-code?state=missing");
    await setup("guard=office-pc");
    const p = await phone(`Away ${w} ${theme}`, w, h, theme);
    await press(p, ".ai-claude .btn", "Sign in");
    await until(p, `document.querySelector('.signin-allow')`);
    check((await says(p)) === "Windows has to let AI run programs on office-pc once. Open Tessera there, choose Claude and press Allow." && !(await buttons(p, ".ai-claude .signin")).length, `${at}: it says where to press it, and nothing else`, await says(p));
    await plain(p, ".ai-claude", at);
    check(!(await fits(p, true)).length, `${at}: …and it fits`, await fits(p, true));
    await p.eval(`document.querySelector('.signin-allow').scrollIntoView({ block: 'center' })`);
    await sleep(300);
    await p.shot(`${SHOTS}/allow-away-${w}-${theme}-1.png`);
    await setup("guard=");
    check(await until(p, has(".ai-claude .signin .btn", "Install Claude Code")), `${at}: allowed there: the next step is here, by itself`, await buttons(p, ".ai-claude .signin"));
    // The computer where it was pressed goes on by itself: two at once would take it from each other.
    check(!(await setup("")).ran.length, `${at}: …and waits for a press`, (await setup("")).ran);
    await p.shot(`${SHOTS}/allow-away-${w}-${theme}-2.png`);
    await p.close();
  }
  finish();
});
