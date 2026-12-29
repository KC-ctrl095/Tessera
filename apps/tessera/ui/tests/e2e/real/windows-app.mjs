// The installed app on a real computer, pressed the way a person presses it (scripts/test-windows.ps1 starts it and
// calls this, one step a call). The window's own pages are reached through the web view's debugging port, which only
// the test opens (WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS). The AI and the place for releases are stand-in.mjs.
//   CDP_PORT=… E2E_OUT=… node windows-app.mjs STEP
//     start               the first page: "Start Tessera here", until it asks for an AI
//     ai ADDRESS          connects the made-up AI and gets to the first chat
//     ask                 a sentence and its answer
//     command [refused]   the AI runs a command, the person allows it (refused: it must say why it can't)
//     claude waits|next   Claude chosen in Settings: Windows has to allow it first, or its installer is next
//     claude signin|chat  Claude Code is there now (claude.mjs): its own sign-in, then the chat goes on with it
//     allow refused|there under the refused command: "Allow", which Windows refuses; or it was allowed meanwhile
//     again               opened again: connected without a question, the chat is there
//     dictate words|talk  the microphone, with a recording in its place and nobody to say yes to a question: what was
//                         said stands in the message box; a spoken conversation
//     update VERSION [app]   Check now, Update, and back as VERSION with the chat
//     unsigned VERSION    a release somebody else signed is not offered
//     failing VERSION [now]  a setup that can't do it: this version goes on and says why
// Runs wherever a page of Tessera is open in a browser with a debugging port, so most of it is tried on Linux too.
import { Page, SHOTS, check, finish, sleep } from "../cdp.mjs";

const port = Number(process.env.CDP_PORT), step = process.argv[2], args = process.argv.slice(3);
const SAID = "Yes, I'm here on your computer.";

/** The app's page, once its window is there. A page and not a frame, a visual or the web view's own tools. */
async function attach(limit = 90000) {
  let why = "nothing answers on the debugging port";
  for (const until = Date.now() + limit; Date.now() < until; await sleep(400)) {
    try {
      const all = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(4000) })).json();
      const target = all.find((t) => t.type === "page" && /^https?:\/\//.test(t.url) && !/\/(board|preview|visual)\//.test(t.url));
      if (!target) { why = `no page of the app among ${JSON.stringify(all.map((t) => t.url))}`; continue; }
      const ws = new WebSocket(target.webSocketDebuggerUrl);
      await new Promise((yes, no) => ((ws.onopen = yes), (ws.onerror = () => no(new Error("the page didn't take the connection")))));
      const waiting = new Map(), hears = new Map();
      let id = 0, gone = false;
      ws.onmessage = ({ data }) => {
        const m = JSON.parse(data), w = waiting.get(m.id);
        if (w) waiting.delete(m.id), m.error ? w.no(new Error(m.error.message)) : w.yes(m.result);
        else if (m.method) for (const f of hears.get(m.method) ?? []) f(m.params);
      };
      ws.onclose = () => { gone = true; for (const w of waiting.values()) w.no(new Error("the window is gone")); waiting.clear(); };
      const conn = {
        send: (method, params = {}) => new Promise((yes, no) => {
          if (gone) return no(new Error("the window is gone"));
          waiting.set(++id, { yes, no });
          ws.send(JSON.stringify({ id, method, params }));
        }),
        on: (_, method, f) => { hears.set(method, [...(hears.get(method) ?? []), f]); return () => {}; },
      };
      const p = new Page(conn, undefined, target.id);
      p.gone = () => gone;
      p.leave = () => ws.close();
      await p.init();
      await p.waitFor(`document.readyState === 'complete' && document.querySelector('#root')?.childElementCount`, 20000);
      return p;
    } catch (e) { why = e.message; }
  }
  throw new Error(`The app's page never came: ${why}`);
}

const seen = (selector, words = "") => `[...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.getClientRects().length && e.textContent.includes(${JSON.stringify(words)}))`;
const text = (p, selector) => p.eval(`${seen(selector)}?.innerText.trim() ?? null`);
/** Presses what a person would press: it has to be there, in view and switched on. */
async function press(p, selector, words = "", limit = 15000) {
  await p.waitFor(`(() => { const e = ${seen(selector, words)}; return e && !e.disabled; })()`, limit).catch(() => { throw new Error(`no ${words || selector} to press`); });
  await p.clickText(selector, words);
}
const shot = (p, name) => p.shot(`${SHOTS}/${name}.png`);
/** The first of these to come true, by name; what is on the screen when none does. */
async function first(p, what, limit) {
  for (const until = Date.now() + limit; Date.now() < until; await sleep(300))
    for (const [name, js] of Object.entries(what)) if (await p.eval(`!!(${js})`).catch(() => false)) return name;
  throw new Error(`none of ${Object.keys(what).join(", ")} within ${limit / 1000} s; on the screen: ${(await p.eval("document.body.innerText").catch(() => "")).slice(0, 700)}`);
}
const COMPOSER = ".pane .composer textarea", answers = `document.querySelector('.pane .transcript')?.innerText ?? ''`;
async function say(p, words) {
  await p.waitFor(seen(COMPOSER), 20000);
  await p.click(COMPOSER);
  await p.type(words);
  await press(p, '.composer [aria-label="Send"]');
}
/** A page of the settings. They are in the sidebar, which a window that isn't wide keeps behind its menu button. */
async function openSettings(p, tab) {
  const gear = '.sb-settings, .rail [aria-label^="Settings"]', menu = '[aria-label="Open sidebar"], .head-menu';
  if (!(await p.eval(`!!${seen(".settings-tab")}`))) {
    if ((await first(p, { gear: seen(gear), menu: seen(menu) }, 15000)) === "menu") await press(p, menu);
    await press(p, gear);
  }
  await press(p, `.settings-tab[data-tab="${tab}"]`);
}
async function openUpdates(p) {
  await openSettings(p, "updates");
  await p.waitFor(seen(".update-title"), 15000);
}
/** What the page about updates says. */
const card = (p) => p.eval(`(() => { const c = document.querySelector('.update-card'), t = (s) => c?.querySelector(s)?.innerText.trim().replace(/\\s+/g, ' ') ?? null; return c && { face: c.dataset.face, title: t('.update-title'), line: t('.update-line'), press: t('.update-go .btn') }; })()`);
async function lookNow(p, done) {
  await openUpdates(p);
  // It may have looked by itself a moment ago, before this release was there: ask again until the answer is the new one.
  for (let i = 0; i < 8; i++) {
    // (Never the button that installs.)
    await press(p, ".update-check, .update-go .btn:not(.btn-primary)", "", 15000).catch(() => {});
    for (let n = 0; n < 10; n++, await sleep(300)) if (done(await card(p))) return card(p);
  }
  return card(p);
}

/** Claude Code's own sign-in in its terminal, up to the account in the list. (Its page isn't opened: it is Anthropic's.) */
async function claudeSignIn(p, what) {
  const screen = `[...document.querySelectorAll('.signin .xterm-rows > div')].map((r) => r.textContent.replace(/\\u00a0/g, ' ')).join('')`;
  const open = `(() => { const b = ${seen(".signin button", "Open sign-in page")}; return b && !b.disabled; })()`;
  const page = await p.waitFor(open, 60000).then(() => true, () => false);
  await shot(p, "6-claude-names-its-page");
  // (Broken at the edge it has blanks in it.)
  const shown = (await p.eval(screen)).replace(/\s/g, "");
  check(what === "there" && page && shown.includes("https://claude.ai/oauth/authorize?z-made-up-for-tests-and-no-real-request-0000"), "Claude Code is found where its installer puts it, and its sign-in names the whole page to open", shown || (await text(p, ".signin")));
  await p.click(".signin .signin-term");
  await p.type("made-up#code");
  await sleep(300);
  await p.key("Enter", "Enter", 0, 13);
  const listed = `!${seen(".signin")} && ${seen(".models-accounts .provider", "Claude")}?.querySelector('.auth-pill.ok')`;
  const done = await p.waitFor(listed, 60000).then(() => true, () => false);
  await sleep(400);
  await shot(p, "6-claude-signed-in");
  check(done, "the code its page gives is typed in, and Claude is signed in", done ? "" : await text(p, ".models-connected"));
}

/** The same chat goes on with Claude: a sentence, and a command it asks for first. */
async function claudeChat(p) {
  const chip = ".pane .model-chip", way = await first(p, { chip: seen(chip), menu: seen(".pane .title-menu") }, 20000);
  if (way === "chip") await press(p, chip);
  else await press(p, ".pane .title-menu"), await press(p, ".tile-opts .opt-model");
  await press(p, ".model-menu .model-item", "Opus");
  await p.waitFor(`!document.querySelector('.model-menu')`, 10000);
  await steps.ask(p, "6-claude-answers");
  await steps.command(p, undefined, "6-claude-command");
  if (way === "chip") check(/Opus/.test(await text(p, chip)), "and it is Claude that the chat says it talks to", await text(p, chip));
}

const steps = {
  async start(p) {
    await p.waitFor(seen(".setup-start h1"), 60000);
    await p.waitFor(seen(".setup-start .btn-primary"), 30000);
    await shot(p, "1-first-page");
    const now = await p.eval(`({ words: ${seen(".setup-start")}.innerText, on: document.querySelector('.setup-start input[type=checkbox]')?.checked, wide: document.documentElement.scrollWidth <= innerWidth, size: innerWidth + " x " + innerHeight + " at " + devicePixelRatio })`);
    check(/Where should Tessera run\?/.test(now.words) && /Start Tessera here/.test(now.words), `the first page asks one thing and has one button (${now.size})`, now.words);
    check(now.on === true && /when I sign in to Windows/.test(now.words) && now.wide, "it says that it will start with Windows, and that is ticked", now);
    const began = Date.now();
    await press(p, ".setup-start .btn-primary", "Start Tessera here");
    const what = await first(p, { asked: seen(".setup-wizard h1"), failed: seen(".setup-start .form-error") }, 150000);
    await sleep(500);
    await shot(p, "2-connect-an-ai");
    check(what === "asked", `one press later Tessera runs and asks for an AI (${((Date.now() - began) / 1000).toFixed(1)} s)`, await text(p, ".setup-start .form-error"));
  },
  async ai(p, address) {
    await p.waitFor(seen(".setup-wizard h1"), 30000);
    await p.click('.ai-own-form [aria-label="Its address"]');
    await p.type(address);
    await press(p, ".ai-own-form button[type=submit]", "Connect");
    const what = await first(p, { chat: `!document.querySelector('.setup-wizard') && ${seen(COMPOSER)}`, said: `document.querySelector('#ai-own-says')?.innerText.trim() && !document.querySelector('.ai-own-form button').disabled && ${seen(".setup-wizard")} && !/Looking|None found|Found on/.test(document.querySelector('#ai-own-says').innerText)` }, 60000);
    await sleep(700);
    await shot(p, "3-first-chat");
    check(what === "chat", "the AI's address is enough to get to the first chat", await text(p, "#ai-own-says"));
  },
  async ask(p, name = "4-it-answers") {
    const count = `(${answers}).split(${JSON.stringify(SAID)}).length`, had = await p.eval(count);
    await say(p, "Are you there?");
    const came = await p.waitFor(`${count} > ${had}`, 60000).then(() => true, () => false);
    await sleep(500);
    await shot(p, name);
    check(came, "it answers a sentence", await p.eval(answers));
  },
  async command(p, refused, name) {
    // Asked a second time in the same chat, only what comes after counts.
    const had = await p.eval(`(${answers}).split(/The command (?:said|didn't run)/).length`);
    await say(p, "Please run a command.");
    const over = `(${answers}).split(/The command (?:said|didn't run)/).length > ${had}`;
    const what = await first(p, { card: seen('.approval [data-answer="allow"]'), over }, 60000);
    check(what === "card", "a new Tessera on Windows asks before it runs a command");
    if (what === "card") {
      await sleep(400);
      await shot(p, name ? `${name}-asks` : refused ? "5-asks-without-guard" : "6-asks-with-guard");
      check(/tessera-ran-this/.test(await text(p, ".approval")), "the question shows the command itself", await text(p, ".approval"));
      await press(p, '.approval [data-answer="allow"]');
      await p.waitFor(over, 90000).catch(() => {});
    }
    await sleep(500);
    await shot(p, name ?? (refused ? "5-refused-without-guard" : "6-command-ran"));
    const said = (await p.eval(answers)).split(/(?=The command (?:said|didn't run))/).at(-1);
    if (refused) check(/didn't run/.test(said) && /Tessera Guard/.test(said) && /Settings/.test(said), "without Tessera Guard no command runs, and it says what is missing and where", said);
    else check(/it ran\./.test(said), "allowed, the command runs and the AI reads what it said", said);
  },
  // As far as Anthropic's installer, which isn't started: that would fetch a program from the internet.
  async claude(p, how) {
    if (how === "chat") return claudeChat(p);
    await openSettings(p, "models");
    await p.waitFor(seen(".models-connected"), 15000);
    if (!(await p.eval(`!!${seen(".connect-card-btn", "Your Claude plan")}`))) await press(p, ".models-connected button", "Connect");
    await press(p, ".connect-card-btn", "Your Claude plan");
    const what = await first(p, { waits: seen(".signin-allow button", "Allow"), next: seen(".signin button", "Install Claude Code"), there: `${seen(".signin button", "Open sign-in page")} || ${seen(".signin-term")}` }, 60000);
    await sleep(400);
    await shot(p, how === "waits" ? "5-claude-asks-first" : how === "next" ? "6-claude-is-next" : "6-claude-signs-in");
    const said = await text(p, ".models-connect .signin");
    if (how === "signin") await claudeSignIn(p, what);
    else if (how === "waits") check(what === "waits" && /Windows has to let AI run programs on this computer/.test(said) && !/Guard|Settings/.test(said), "Claude chosen: Windows has to allow it first, in one sentence with one button", said);
    else check(what !== "waits", "allowed, choosing Claude goes on with Anthropic's own installer", said);
    await p.key("Escape");
    await p.waitFor(`!${seen(".settings-tab")}`, 5000).catch(() => press(p, '[aria-label="Close settings"]'));
    // Back where it was opened: in a small window that is the open sidebar.
    const back = '.drawer-layer.open [aria-label="Close sidebar"]';
    if (await p.eval(`!!${seen(back)}`)) await press(p, back), await p.waitFor(`!${seen(back)}`, 5000);
  },
  async allow(p, how) {
    const offer = ".item-foot .signin-allow";
    await p.waitFor(seen(offer), 30000).catch(() => {});
    const once = await p.eval(`document.querySelectorAll(${JSON.stringify(offer)}).length`);
    if (how === "refused") {
      const said = await text(p, offer);
      await shot(p, "5-allow");
      check(once === 1 && /Windows has to let AI run programs on this computer/.test(said) && !/Guard|Settings/.test(said), "under the answer it says once what is missing", said);
      await press(p, `${offer} button`, "Allow");
      await p.waitFor(seen(`${offer} button`, "Try again"), 90000).catch(() => {});
      await shot(p, "5-windows-said-no");
      const after = await text(p, `${offer} .signin-now`);
      check((await p.eval(`!!${seen(`${offer} button`, "Try again")}`)) && after && !/lets AI run programs now/.test(after), "Windows says no: it says so, and it can be tried again", after);
      return;
    }
    await p.waitFor(seen(offer, "Windows lets AI run programs now"), 30000).catch(() => {});
    await shot(p, "6-allowed");
    check(/lets AI run programs now/.test(await text(p, offer)), "allowed meanwhile, the page knows it by itself", await text(p, offer));
    const had = await p.eval(`document.querySelectorAll('.pane .item-foot .turn-foot').length`);
    await press(p, `${offer} button`, "Try again");
    const over = `document.querySelectorAll('.pane .item-foot .turn-foot').length > ${had} && !document.querySelector('.pane .composer [aria-label="Stop"]')`;
    if ((await first(p, { card: seen('.approval [data-answer="allow"]'), over }, 60000)) === "card") await press(p, '.approval [data-answer="allow"]');
    await p.waitFor(over, 90000).catch(() => {});
    await sleep(500);
    await shot(p, "6-tried-again");
    const last = (await p.eval(answers)).split("Windows allows it now").at(-1);
    check(!(await p.eval(`!!${seen(offer)}`)) && !/didn't run/.test(last), "“Try again” goes on, and nothing is left to press", last);
  },
  // The microphone, pressed as a person presses it; a recording plays in its place. "talk" is a spoken conversation.
  async dictate(p, what) {
    const mic = '.pane .composer [aria-label="Voice input"]', done = '.pane .composer [aria-label="Finish recording"]';
    const now = () => p.eval(`(() => { const c = document.querySelector('.pane .composer'), t = (s, of = c) => of?.querySelector(s)?.innerText?.trim() || null; return { phase: c?.querySelector('.voice-status')?.dataset.phase ?? null, label: t('.voice-label'), words: t('.voice-words'), box: c?.querySelector('textarea')?.value ?? null, toast: [...document.querySelectorAll('.toast')].map((e) => e.innerText.trim()).join(' | ') || null, choice: t('.voice-choice', document) }; })()`);
    if (what === "words") {
      await p.eval(`document.querySelector('.pane .composer textarea')?.focus()`);
      await press(p, mic);
      const began = Date.now();
      let last = "", s;
      for (; Date.now() - began < 90000; await sleep(150)) {
        s = await now();
        const say = `${s.phase}, ${s.label ?? ""}${s.toast ? ` (${s.toast})` : ""}${s.choice ? ` [${s.choice}]` : ""}`;
        if (say !== last) console.log(`note ${((Date.now() - began) / 1000).toFixed(1)} s: ${say}`), (last = say);
        if (s.phase === "listening") break;
      }
      check(s.phase === "listening", "the microphone listens", s);
      const words = new Set();
      for (let i = 0; i < 45; i++, await sleep(200)) { const { box } = await now(); if (box) words.add(box); }
      await shot(p, "9-microphone-listens");
      check(words.size > 1, `words come while somebody speaks (${words.size} times): “${[...words].at(-1) ?? ""}”`);
      if (await p.eval(`!!${seen(done)}`)) await press(p, done);
      const came = await p.waitFor(`/moon|bright|garden/i.test(document.querySelector('.pane .composer textarea')?.value ?? '')`, 40000).then(() => true, () => false);
      await sleep(600);
      s = await now();
      await shot(p, "9-dictated");
      check(came && s.phase === null, `and what was said stands in the message box: “${s.box}”`, s);
      await p.eval(`(() => { const t = document.querySelector('.pane .composer textarea'); t.focus(); t.select(); })()`);
      await p.key("Backspace", "Backspace", 0, 8);
      return;
    }
    const call = '.pane .composer [aria-label="Start voice conversation"]';
    if (!(await p.waitFor(seen(call), 20000).then(() => true, () => false))) return console.log(`note no conversation is offered here: ${await text(p, ".pane .composer")}`);
    await press(p, call);
    const phases = [], began = Date.now();
    let answered = false;
    for (; Date.now() - began < 60000; await sleep(120)) {
      const s = await now(), say = `${s.phase} ${s.label ?? ""}${s.toast ? ` (${s.toast})` : ""}`;
      if (phases.at(-1)?.say !== say) phases.push({ at: Date.now() - began, say });
      if (s.phase === "speaking" && !answered) answered = true, await shot(p, "9-the-answer-is-spoken");
      if (answered && s.phase !== "speaking") break;
      if (s.toast) break;
    }
    console.log(`note the conversation: ${phases.slice(0, 24).map((x) => `${(x.at / 1000).toFixed(1)} s ${x.say}`).join("; ")}`);
    check(phases.some((x) => /^speaking/.test(x.say)), "asked aloud, the answer is spoken", phases.at(-1));
    const said = await p.eval(`document.querySelector('.pane .transcript')?.innerText.slice(-600) ?? ''`);
    check(/moon|bright|garden/i.test(said), "and what was said stands in the chat", said);
    await p.key("Escape");
    await p.waitFor(seen(mic), 15000).catch(() => {});
    check(await p.eval(`!!${seen(mic)}`), "Escape ends the conversation", await now());
  },
  async again(p) {
    const what = await first(p, { chat: seen(COMPOSER), asked: `${seen(".setup-start")} || ${seen(".setup-wizard")} || ${seen(".code-input")}` }, 60000);
    await sleep(1500);
    check(what === "chat", "opened again it is connected without a question");
    if (!(await p.eval(`(${answers}).includes(${JSON.stringify(SAID)})`))) await p.eval(`${seen(".srow-main", "First steps")}?.click()`);
    const there = await p.waitFor(`(${answers}).includes(${JSON.stringify(SAID)})`, 20000).then(() => true, () => false);
    await shot(p, `7-again-${args[0] ?? "opened"}`);
    check(there, "and the chat is there", await p.eval("document.body.innerText.slice(0, 500)"));
  },
  async update(p, version) {
    await openUpdates(p);
    let c = await card(p);
    // After a setup that failed, the same button goes on with the release that is there now.
    const again = c?.face === "failed", button = again ? "Try again" : "Update";
    if (!again) c = await lookNow(p, (c) => c?.title?.includes(`${version} is ready`));
    await shot(p, `8-${version}-ready`);
    check((again || c?.face === "ready") && c.press === button, again ? "after a setup that failed, one button tries again" : `it finds ${version} and offers one button`, c);
    await press(p, ".update-go .btn", button);
    await sleep(400);
    await shot(p, `8-${version}-running`).catch(() => {});
    const began = Date.now();
    while (!p.gone() && Date.now() - began < 240000) await sleep(200);
    if (!p.gone()) {
      await shot(p, `8-${version}-stays`);
      return check(false, "the app makes room for the new one", await card(p));
    }
    p = await attach(240000).catch(() => null);
    if (!check(p, "the app opens again by itself")) return;
    console.log(`       (${((Date.now() - began) / 1000).toFixed(1)} s without a window)`);
    await openUpdates(p).catch(() => {});
    const done = (c) => c && /current|done/.test(c.face) && c.title.includes(version);
    for (const until = Date.now() + 120000; !done((c = await card(p).catch(() => null))) && Date.now() < until; ) await sleep(500);
    await shot(p, `8-${version}-done`);
    check(done(c), `one press later app and server are ${version}`, c);
    const rows = await p.eval(`[...document.querySelectorAll('.update-where .setting-row')].map((r) => r.innerText.replace(/\\s+/g, ' '))`);
    // (What another device has is updated there, and says so.)
    const own = rows.filter((r) => !/Update it there/.test(r));
    check(own.every((r) => !/\d+\.\d+\.\d+/.test(r) || r.includes(version)), "nothing on this computer is left behind", rows);
    p.leave();
  },
  async unsigned(p, version) {
    const c = await lookNow(p, (c) => /signed/.test(c?.line ?? ""));
    await shot(p, "9-signed-by-another");
    check(/isn't signed by Tessera's maker/.test(c?.line ?? "") && !c.title.includes(version) && c.press !== "Update", "a release somebody else signed is refused in plain words, with nothing to press", c);
  },
  async failing(p, version, now) {
    let c = await lookNow(p, (c) => c?.title?.includes(`${version} is ready`));
    check(c?.press === "Update", `${version} is offered`, c);
    await press(p, ".update-go .btn", "Update");
    for (const until = Date.now() + 180000; !p.gone() && Date.now() < until && (c = await card(p).catch(() => null))?.face !== "failed"; ) await sleep(400);
    if (p.gone()) {
      p = await attach(120000);
      await openUpdates(p);
      c = await card(p);
    }
    await shot(p, "10-setup-failed");
    check(c?.face === "failed" && /still|nothing was changed|is back/i.test(c.line), "a setup that can't do it: the version before goes on, and the page says so", c);
    if (now) check((await text(p, '.settings-tab[data-tab="updates"]'))?.length > 0, "the app still answers", now);
    p.leave();
  },
};

try {
  if (!steps[step] || !port) throw new Error("CDP_PORT=… windows-app.mjs start | ai ADDRESS | ask | command [refused] | claude waits|next|signin|chat | allow refused|there | again | update VERSION | unsigned VERSION | failing VERSION");
  const p = await attach();
  await steps[step](p, ...args);
  if (!p.gone()) {
    const loud = p.errors.filter((e) => !/ResizeObserver loop/.test(e));
    check(!loud.length, "the page itself reports no error", loud);
    p.leave();
  }
} catch (e) {
  check(false, `${step}: gets to its end`, String(e.message).slice(0, 900));
  await attach(3000).then((p) => shot(p, `broke-${step}`).finally(() => p.leave())).catch(() => {});
}
finish();
process.exit(process.exitCode);
