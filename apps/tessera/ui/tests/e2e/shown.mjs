// Whatever an agent shows is drawn in the chat where it was shown: never replaced
// by a sentence, never "appears earlier", never a failed attempt, never only a download. One
// check or more per rule, on a phone and on a desktop. Synthetic content only.
import { MOCK, SHOTS, check, device, finish, inFrames, mock, run, signIn, sleep } from "./cdp.mjs";
import { clip, landscape, pages, place, portrait, sound } from "../../dev/draw-fixture.mjs";

const PANE = ".pane.focused .transcript";
const chat = (title, turns) => mock("/__mock/draw-chat", { title, turns });
const one = (html, before = "Here it is:", after) => [{ q: "Show me.", steps: [{ show: "v", title: "The visual", html }], answer: [before, place("v"), after].filter(Boolean).join("\n\n") }];
const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => { ${js} })`);

/** What the figures of the chat on screen look like, in reading order. */
const figures = (p) => p.eval(`[...document.querySelectorAll('${PANE} .ivis')].filter(f => f.getClientRects().length && f.checkVisibility({ opacityProperty: true, visibilityProperty: true })).map(f => {
  const r = f.getBoundingClientRect(), body = f.querySelector('.ivis-body'), b = body?.getBoundingClientRect(), box = f.querySelector('.ivis-frame-box'), frame = box?.querySelector('iframe'), x = frame && box.getBoundingClientRect(), more = f.querySelector('.ivis-more');
  return { board: f.dataset.board, place: f.dataset.place, h: Math.round(r.height), top: Math.round(r.top), left: Math.round(r.left), right: Math.round(r.right), body: b && Math.round(b.height), col: body?.clientWidth, scrollW: body?.scrollWidth,
    ready: !!box?.classList.contains('ready'), small: !!box?.classList.contains('small'), frame: x && { w: Math.round(x.width), h: Math.round(x.height) },
    more: more && { text: more.textContent.trim(), open: more.getAttribute('aria-expanded'), h: Math.round(more.getBoundingClientRect().height) },
    line: f.querySelector('.ivis-line')?.textContent.trim() ?? null, zoom: !!f.querySelector('.ivis-zoom'), img: !!f.querySelector('img') };
})`);
const words = (p) => p.eval(`document.querySelector('${PANE}')?.innerText ?? ''`);
const listed = async (path) => (await fetch(MOCK + path)).json();
const told = async (id) => (await listed("/__mock/drawn")).filter((d) => d.id === id);
const until = async (fn, ms = 8000) => {
  for (const end = Date.now() + ms; ; await sleep(100)) {
    const v = await fn();
    if (v || Date.now() > end) return v;
  }
};
async function open(p, s) {
  await ws(p, `m.openSession('${s.session.id}', { pane: m.workspace.focused() })`);
  await p.waitFor(`document.querySelector('${PANE} .msg-assistant')`, 15000);
}
const ready = (p, n = 1) => p.waitFor(`document.querySelectorAll('${PANE} .ivis-frame-box.ready').length >= ${n}`, 15000).catch(() => {});
/** No sentence stands in for a visual. */
const EXCUSES = /doesn.t fit|didn.t draw|appears earlier|couldn.t be shown|scroll sideways|updated further down/i;

async function pagesOfEveryShape(p, tag, w, h) {
  // A page as tall as a poster: its share of the chat, then the rest in place.
  let s = await chat("Long", one(pages.long));
  await open(p, s);
  await ready(p);
  await sleep(600);
  const view = await p.eval(`document.querySelector('${PANE}').clientHeight`);
  let [f] = await figures(p);
  check(f?.ready && f.frame.h > 2500 && f.body <= Math.ceil(view * 0.8) && f.body > view * 0.6 && f.more?.open === "false" && f.more.text === "Show all" && f.more.h >= 44,
    `${tag}: a 3,000 px page takes its share of the chat and offers the rest`, { f, view });
  const scrollers = () => p.eval(`(() => { const f = document.querySelector('${PANE} .ivis'); return [f, ...f.querySelectorAll('*')].filter(e => /auto|scroll/.test(getComputedStyle(e).overflowY)).length; })()`);
  check((await scrollers()) === 0, `${tag}: …with no scroll area of its own that catches a finger`);
  const drawn = await until(async () => (await told(s.boards.v)).at(-1));
  check(drawn?.drawing.state === "drawn" && drawn.version === 1 && drawn.drawing.height > 2500 && Math.abs(drawn.drawing.shown - f.body) <= 2 && drawn.drawing.scale === 100 && drawn.drawing.on_screen === true && !drawn.drawing.errors,
    `${tag}: the agent is told how tall it is and how much of it is seen`, drawn);
  const closed = f;
  await p.eval(`document.querySelector('${PANE} .ivis-more').click()`);
  await sleep(700);
  [f] = await figures(p);
  check(f.more?.open === "true" && f.more.text === "Show less" && f.body === f.frame.h && Math.abs(f.top - closed.top) <= 1,
    `${tag}: Show all opens it to its full height, from where it was`, { was: closed.top, f });
  await sleep(600);
  check(Math.abs((await figures(p))[0].top - closed.top) <= 1, `${tag}: …and it stays there`);
  // To its foot, and closed from there: the control is still under the finger.
  await p.eval(`(() => { const b = document.querySelector('${PANE} .ivis-more'); b.dispatchEvent(new WheelEvent('wheel', { deltaY: 1000, bubbles: true })); b.scrollIntoView({ block: 'center' }); })()`);
  await sleep(500);
  const btn = () => p.eval(`Math.round(document.querySelector('${PANE} .ivis-more').getBoundingClientRect().top)`);
  const before = await btn();
  await p.eval(`document.querySelector('${PANE} .ivis-more').click()`);
  await sleep(500);
  [f] = await figures(p);
  check(f.more?.open === "false" && f.body > view * 0.6 && f.body <= Math.ceil(view * 0.8) && Math.abs((await btn()) - before) <= 90, `${tag}: Show less folds it where the reader is`, { before, after: await btn(), body: f.body, was: closed.body, view });

  // The usual answer: a sentence under the visual, in a chat just opened (from a notification, say).
  const under = "The sentence under it.";
  for (const [name, px] of [["taller than its first frame", Math.round(view * 0.8) - 40], ["shorter than its first frame", 90], ["a last row taller than its share", Math.round(view * 0.8 * 1.12)]]) {
    s = await chat(name, one(`<div style="height:${px}px;background:#357">Page</div>`, "Here it is:", under));
    await open(p, s);
    await ready(p);
    await sleep(700);
    [f] = await figures(p);
    const end = await p.eval(`(() => { const t = document.querySelector('${PANE}'); return Math.round(t.scrollHeight - t.clientHeight - t.scrollTop) || 0; })()`);
    check(f?.ready && !f.more && Math.abs(f.body - px) <= 1 && end <= 2, `${tag}: with text under it, a page ${name} is shown whole at once, the chat still at its end`, { f, px, end });
  }
  // Somebody who scrolled up to a visual that draws only then keeps the page they are reading. It takes
  // its own height once its foot is below the screen; above it, that would move what is being read.
  const filler = (n, word) => Array.from({ length: n }, (_, i) => `${word} paragraph ${i + 1}, a line of text that is here to be read by somebody.`).join("\n\n");
  const wheel = async (deltaY, wait = 350) => {
    await p.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: w / 2, y: h / 2, deltaX: 0, deltaY });
    await sleep(wait);
  };
  const near = (dy) => p.eval(`(() => { const t = document.querySelector('${PANE}').getBoundingClientRect(), r = document.querySelector('${PANE} .ivis, ${PANE} .visual-slot').getBoundingClientRect(); return Math.round(r.top - t.top - (${dy})); })()`);
  /** Where a paragraph is on every frame; `inPage`: in the page's own measure, so scrolling alone changes nothing. */
  const track = (text, inPage = false) => p.eval(`(() => { const t = document.querySelector('${PANE}'), e = [...t.querySelectorAll('.md-answer p')].find(x => x.textContent.startsWith(${JSON.stringify(text)})); const o = window.__tops = []; window.__track = true; (function f() { o.push(Math.round(e.getBoundingClientRect().top + (${inPage} ? t.scrollTop : 0))); if (window.__track) requestAnimationFrame(f); })(); })()`);
  const moved = async () => {
    const tops = await p.eval(`(() => { window.__track = false; return window.__tops; })()`);
    return Math.max(...tops) - Math.min(...tops);
  };
  for (const way of ["below", "above"]) {
    s = await chat(`Reader ${way}`, one('<div id="a"></div><script>setTimeout(() => { document.querySelector("#a").innerHTML = "<div style=\\"height:460px;background:#357\\">Drawn</div>" }, 900)</script>', filler(24, "Early"), `${under}\n\n${filler(50, "Late")}`));
    await open(p, s);
    await sleep(700);
    const far = await near(90);
    await wheel(far);
    await track(under);
    await ready(p);
    await sleep(900);
    let by = await moved();
    [f] = await figures(p);
    check(f?.ready && f.top > 0 && f.top < h && far < -400 && by <= 1 && f.body < 460 && f.more?.text === "Show all", `${tag}: for a reader who scrolled up to it, nothing moves when it draws`, { f, far, by });
    const kept = f.body;
    if (way === "below") {
      // Its title stays in sight, its foot goes below.
      await wheel(await near(view - 200));
      await track("Early paragraph 24");
      await sleep(700);
    } else {
      // All of it goes above, under a hand that does not rest on the way.
      await track(under, true);
      for (let i = 0; i < 8; i++) await wheel(Math.ceil((f.h + 160) / 8), 60);
      await sleep(700);
    }
    by = await moved();
    [f] = await figures(p);
    if (way === "below") check(f?.ready && f.body === 460 && !f.more && by <= 1, `${tag}: …and it is whole once its foot is below the screen, nothing in sight moved`, { f, by });
    else check(f?.ready && f.body === kept && f.top < 0 && by <= 1, `${tag}: …and scrolled away at the top it takes no other height: the text under it does not jump`, { f, kept, by });
  }

  // Made for a much wider screen.
  s = await chat("Wide", one(pages.wide));
  await open(p, s);
  await ready(p);
  await sleep(500);
  [f] = await figures(p);
  const phone = h > 900 || f.col < 500;
  if (phone) {
    check(f.ready && f.small && f.zoom && Math.abs(f.frame.w - f.col) <= 1 && f.scrollW <= f.col + 1, `${tag}: a page 1,000 px wide is drawn smaller, all of it`, f);
    check((await until(async () => (await told(s.boards.v)).at(-1)))?.drawing.scale < 60, `${tag}: …and the agent is told how much smaller`);
    await p.eval(`document.querySelector('${PANE} .ivis-zoom').click()`);
    const big = await until(() => p.eval(`(() => { const f = document.querySelector('.inline-full iframe'), b = f?.closest('.ivis-frame-box'); return b?.classList.contains('ready') && f.clientWidth >= 1000 ? { w: f.clientWidth, scale: f.getBoundingClientRect().width / f.clientWidth, scrolls: f.closest('.figure-scroll').scrollWidth >= f.getBoundingClientRect().width } : null; })()`));
    check(!!big && big.scale >= 0.61 && big.scrolls, `${tag}: …a tap enlarges it to a size it can be read at`, big);
    await p.eval(`document.querySelector('.reader-back').click()`);
  } else check(f.ready && f.small && !f.zoom && Math.abs(f.frame.w - f.col) <= 1 && f.scrollW <= f.col + 1 && f.col / 1000 >= 0.6, `${tag}: a page too wide for its column is drawn smaller, all of it, and stays usable`, f);

  for (const [name, html] of [["9 px labels", pages.small], ["fixed side columns", pages.pan], ["only plain boxes, no words", '<div style="display:flex;gap:6px;height:120px"><div style="flex:1;background:#c33"></div><div style="flex:1;background:#3c3"></div></div>'],
    ["everything placed by hand", '<div style="position:absolute;left:20px;top:20px">Placed by hand</div>'], ["clipped text", '<div style="width:200px;height:20px;overflow:hidden">One long line that is cut by its own box, and one more</div>']]) {
    s = await chat(name, one(html));
    await open(p, s);
    await ready(p);
    [f] = await figures(p);
    const text = await words(p);
    check(!!f?.ready && !f.line && f.body >= 32 && !EXCUSES.test(text), `${tag}: a page with ${name} is just drawn`, { f, text: text.slice(-160) });
  }

  // Sized to its own window, twice over: every height it gets would double it.
  s = await chat("Doubles", one('<div style="height:200vh;background:#357">Twice the window</div>'));
  await open(p, s);
  await ready(p);
  await sleep(1500);
  [f] = await figures(p);
  check(f?.ready && f.frame.h < 1000, `${tag}: a page sized to its own window doesn't grow without end`, f);
  // Sized to a part of it (a chart of 80vh): as tall as it would be in a small window, not the strip that is left
  // when each new frame is cut to the page and the page then to the frame. Enlarged, the view is its window.
  const bars = (h) => `<div style="height:${h};background:#357;color:#fff">Bars</div>`;
  const canvas = '<canvas id="c"></canvas><script>(onresize = () => { c.width = innerWidth; c.height = innerHeight * .9; c.getContext("2d").fillRect(0, 0, c.width, c.height); })()</script>';
  for (const [name, html, least] of [["a chart of 80vh", bars("80vh"), 200], ["a heading, a chart of 80vh and a note", `<h2 style="margin:0">Prices</h2>${bars("80vh")}<p>From this week.</p>`, 330],
    ["a canvas drawn at nine tenths", canvas, 200],
    ["a bar at the window's foot", '<p style="margin:0">Some text</p><div style="position:fixed;left:0;right:0;bottom:0;height:40px;background:#a53">Total 620</div>', 200]]) {
    s = await chat(name, one(html));
    await open(p, s);
    await ready(p);
    await sleep(900);
    [f] = await figures(p);
    check(f?.ready && !f.more && f.body >= least && f.body === f.frame.h && f.frame.h < h * 0.75, `${tag}: ${name} is drawn at a readable height, whole`, f);
    await p.eval(`document.querySelector('${PANE} .ivis .figure-open').click()`);
    const big = await until(() => p.eval(`(() => { const b = document.querySelector('.inline-full .ivis-frame-box.ready'), v = document.querySelector('.inline-full .figure-scroll'); const h = Math.floor(b?.getBoundingClientRect().height); return h > v?.clientHeight * .6 && { h, view: v.clientHeight }; })()`));
    check(!!big && big.h <= big.view, `${tag}: …and enlarged it takes the view for its window`, big || (await p.eval(`document.querySelector('.inline-full .ivis-frame-box')?.offsetHeight`)));
    await p.eval(`document.querySelector('.reader-back').click()`);
  }
  // Its script can run before the browser has given the frame a size, most often in the enlarged view, whose page comes from
  // the cache at once: it is told once there is one. (Right after a frame of the screen there is the most time for that.)
  s = await chat("Early", one(canvas));
  await open(p, s);
  await p.waitFor(`document.querySelector('${PANE} .ivis[data-board="${s.boards.v}"] .ivis-frame-box.ready')`, 8000);
  const early = await p.eval(`(async () => {
    const src = document.querySelector('${PANE} .ivis iframe').src, heights = [];
    for (let i = 0; i < 40; i++) heights.push(await new Promise((done) => {
      const f = Object.assign(document.createElement('iframe'), { src, sandbox: 'allow-scripts', style: 'position:fixed;inset:0;width:300px;height:500px' });
      let last = 0;
      const heard = (e) => { if (f.contentWindow && e.source === f.contentWindow && e.data?.tessera === 'size' && (last = e.data.height) > 400) over(); };
      const over = () => { removeEventListener('message', heard); f.remove(); done(last); };
      addEventListener('message', heard);
      setTimeout(over, 1000);
      requestAnimationFrame(() => setTimeout(() => document.body.append(f)));
    }));
    return heights;
  })()`);
  check(early.every((h) => h > 400), `${tag}: a page that drew before its frame had a size draws again once it has one`, early);

  // Nothing drew: a line, not a frame, and a way to try again.
  s = await chat("Blank", one(pages.blank, "Here it is:", "Tell me."));
  await open(p, s);
  f = await until(async () => (await figures(p)).find((x) => x.line));
  check(!!f && f.h <= 64 && /Nothing was drawn/.test(f.line) && /Try again/.test(f.line), `${tag}: a page that drew nothing is one calm line`, f);
  const blank = await until(async () => (await told(s.boards.v)).at(-1));
  check(blank?.drawing.state === "blank" && blank.drawing.shown === 0 && blank.drawing.errors?.length >= 1 && blank.drawing.errors.every((e) => /^[A-Za-z]*Error( on line \d+)?$/.test(e)), `${tag}: …and the agent gets the error's name and line`, blank);
  check(f?.line.includes(`Nothing was drawn: ${blank?.drawing.errors?.join(", ")}.`), `${tag}: …as the line in the chat says`, f?.line);
  const loads = () => p.eval(`document.querySelector('${PANE} .ivis iframe')?.src ?? ''`);
  await p.eval(`window.__was = document.querySelector('${PANE} .ivis iframe')`);
  await p.eval(`document.querySelector('${PANE} .ivis-line .link-btn').click()`);
  check(!!(await until(() => p.eval(`(() => { const f = document.querySelector('${PANE} .ivis iframe'); return !!f && f !== window.__was; })()`))), `${tag}: Try again loads it anew`, await loads());
  // Slow, and wider than its column: taken for blank at first, it still takes the line's place once it draws.
  s = await chat("Late", one('<div id="a"></div><script>setTimeout(() => { document.querySelector("#a").innerHTML = "<div style=\\"width:1300px;height:300px;background:#357\\">Drawn late</div>" }, 4000)</script>', "Here it is:", "Tell me."));
  await open(p, s);
  const waited = await until(async () => (await figures(p)).find((x) => x.line));
  const came = await until(async () => { const [x] = await figures(p); return x && !x.line && x.ready && x.small && Math.abs(x.frame.w - x.col) <= 1 ? x : null; }, 10000);
  check(!!waited && !!came, `${tag}: a page that draws late is drawn all the same`, { waited: !!waited, now: came ?? (await figures(p)) });
  s = await chat("Blocked", one(pages.cdn));
  await open(p, s);
  const cdn = await until(async () => (await told(s.boards.v)).at(-1));
  check(!!cdn?.drawing.errors?.includes("Blocked, visuals have no network") && !/https?:/.test(JSON.stringify(cdn.drawing.errors)), `${tag}: the agent is told that a script from the network was blocked, in our words`, cdn);
}

async function placesOverTurns(p, tag) {
  const q = "Where can I park?";
  // The same visual, asked for again two answers later.
  let s = await chat("Again", [
    { q, steps: [{ show: "v", title: "Where to park", html: pages.parking }], answer: `Four places:\n\n${place("v")}` },
    { q: "And from the station?", answer: "Ten minutes on foot." },
    { q: "Show me the map again.", answer: `Here:\n\n${place("v")}\n\nLot A is closest.` }]);
  await open(p, s);
  await ready(p, 2);
  let f = await figures(p);
  check(f.length === 2 && f.every((x) => x.board === s.boards.v && x.ready) && !(await p.eval(`!!document.querySelector('${PANE} .ivis-moved')`)), `${tag}: shown again two answers later, it is drawn again there`, f.map((x) => [x.place, x.ready]));
  // Shown again by a call alone, no block in the answer.
  s = await chat("Again by a call", [
    { q, steps: [{ show: "v", title: "Where to park", html: pages.parking }], answer: "Four places." },
    { q: "Show me again.", steps: [{ show: "v" }], answer: "There it is." }]);
  await open(p, s);
  await ready(p, 1);
  await sleep(500);
  f = await figures(p);
  check(f.at(-1)?.place === Object.values(s.calls).at(-1) && f.at(-1).ready, `${tag}: a later call that shows it draws it there`, f.map((x) => x.place));

  // Updated in a later turn: the older place leads to the newer.
  s = await chat("Updated", [
    { q, steps: [{ show: "v", title: "Where to park", html: pages.parking }], answer: `Four places:\n\n${place("v")}` },
    { q: "Check again.", steps: [{ show: "v", html: pages.parking2 }], answer: `Two more:\n\n${place("v")}` }]);
  await open(p, s);
  await ready(p);
  await sleep(400);
  f = await figures(p);
  const moved = await p.eval(`[...document.querySelectorAll('${PANE} .ivis-moved')].map(e => ({ text: e.innerText.replace(/\\s+/g, ' ').trim(), h: e.getBoundingClientRect().height, slot: e.parentElement.getBoundingClientRect().height, tag: e.tagName }))`);
  check(f.length === 1 && moved.length === 1 && /^Where to park updated below$/.test(moved[0].text) && moved[0].h >= 44 && moved[0].h <= 48 && moved[0].slot <= 56 && moved[0].tag === "BUTTON", `${tag}: an older version is one quiet line`, { moved, f: f.map((x) => x.place) });
  await p.eval(`document.querySelector('${PANE}').scrollTop = 0`);
  await sleep(300);
  await p.eval(`document.querySelector('${PANE} .ivis-moved').click()`);
  const led = () => p.eval(`(() => { const r = document.querySelector('${PANE} .ivis').getBoundingClientRect(), v = document.querySelector('${PANE}').getBoundingClientRect(); return { at: Math.round(r.top - v.top), seen: r.top < v.bottom - 60 && r.bottom > v.top + 60 }; })()`);
  const there = await until(async () => { const l = await led(); return l.seen && l; });
  check(!!there, `${tag}: …and a tap on it leads to the new one`, await led());
  await sleep(800);
  check((await led()).seen, `${tag}: …and stays there`, { there, now: await led() });

  // Several tries in one turn: only the last is seen.
  s = await chat("Tries", [{ q, steps: [{ show: "v", title: "Where to park", html: pages.parking }, { bash: "date" }, { show: "v", html: pages.parking2 }], answer: "Done." }]);
  await open(p, s);
  await ready(p);
  await sleep(500);
  f = await figures(p);
  check(f.length === 1 && f[0].place === Object.values(s.calls).at(-1), `${tag}: within one turn it is drawn once, at its last showing`, f.map((x) => x.place));
  const rows = () => p.eval(`[...document.querySelectorAll('${PANE} .item-board')].filter(e => e.getClientRects().length).length`);
  check((await rows()) === 1, `${tag}: …and the earlier one leaves no gap`, await rows());
  // Held after a reload, from the records alone.
  const was = f.map((x) => x.place);
  await p.reload(1500);
  await p.waitFor(`document.querySelector('.workspace')`, 20000);
  await open(p, s);
  await ready(p);
  await sleep(500);
  check((await figures(p)).map((x) => x.place).join() === was.join(), `${tag}: …the same after a reload`, was);
}

/** The agent's call waits to hear how a page came out, so it draws while the call still runs, unseen until the answer has had its say. */
async function whileItRuns(p, tag) {
  const s = await chat("While it runs", [{ q: "Show me.", steps: [{ show: "v", title: "Where to park", html: pages.parking }], answer: "Four places." }]);
  const call = Object.values(s.calls)[0];
  await p.eval(`__mod('lib/store.ts').then(async ({ state, setState, ensureLoaded }) => {
    const id = '${s.session.id}', put = (...args) => setState('sessions', id, ...args);
    await ensureLoaded(id);
    const { entries, results } = JSON.parse(JSON.stringify(state.sessions[id]));
    put('info', 'status', 'running');
    put('results', '${call}', undefined);
    put('entries', entries.slice(0, -2));
    window.callEnds = () => { put('results', '${call}', results['${call}']); put('entries', entries.slice(0, -1)); };
    window.answerEnds = () => { put('entries', entries); put('info', 'status', 'idle'); };
  })`);
  await ws(p, `m.openSession('${s.session.id}', { pane: m.workspace.focused() })`);
  const t = Date.now(), heard = await until(async () => (await told(s.boards.v)).at(-1), 6000);
  check(heard?.drawing.state === "drawn" && heard.drawing.on_screen === true && heard.drawing.height > 100, `${tag}: the agent hears how a page came out while its call still runs`, { heard, ms: Date.now() - t });
  const unseen = () => p.eval(`(() => { const chat = document.querySelector('${PANE}'), row = chat.querySelector('.item-board'), r = row.querySelector('.ivis-body').getBoundingClientRect(), v = chat.getBoundingClientRect();
    const hit = document.elementFromPoint((r.left + r.right) / 2, Math.min(v.bottom - 8, Math.max(v.top + 8, (r.top + r.bottom) / 2)));
    return { row: row.getBoundingClientRect().height, taps: !!hit?.closest('.ivis'), scrolls: chat.scrollHeight - chat.clientHeight, focusable: [...row.querySelectorAll('button')].filter(b => b.checkVisibility({ visibilityProperty: true })).length }; })()`);
  const now = await unseen();
  const quiet = () => p.eval(`document.querySelector('${PANE} .item-board .ivis-body').inert`);
  check(!(await figures(p)).length && now.row === 0 && !now.taps && !now.focusable && now.scrolls <= 0 && (await quiet()), `${tag}: …and it takes no room, no taps and no keyboard meanwhile`, now);
  await p.eval(`callEnds()`);
  await sleep(400);
  check(!(await figures(p)).length, `${tag}: …also until the next message is written`);
  await p.eval(`answerEnds()`);
  await ready(p);
  const f = await until(async () => { const [f] = await figures(p); return f?.ready && f; });
  const under = await p.eval(`document.querySelector('${PANE} .ivis').getBoundingClientRect().top - document.querySelector('${PANE} .md-answer').getBoundingClientRect().bottom`);
  check(!!f && under >= 0 && !(await quiet()), `${tag}: …then it is there, under the answer that didn't place it`, { f, under });

  // Two in a row: the first would only be seen to move once the answer says where both go.
  const two = await chat("Two in a row", [{ q: "Show me both.", steps: [{ show: "v", title: "The lots", html: pages.parking }, { show: "w", title: "All of them", html: pages.parking2 }], answer: `First:\n\n${place("v")}\n\nThen:\n\n${place("w")}` }]);
  await p.eval(`__mod('lib/store.ts').then(async ({ state, setState, ensureLoaded }) => {
    const id = '${two.session.id}', put = (...args) => setState('sessions', id, ...args);
    await ensureLoaded(id);
    const { entries } = JSON.parse(JSON.stringify(state.sessions[id]));
    put('info', 'status', 'running');
    put('entries', entries.slice(0, -3));
    window.nextEntry = (n) => { put('entries', entries.slice(0, entries.length - n)); if (!n) put('info', 'status', 'idle'); };
  })`);
  await ws(p, `m.openSession('${two.session.id}', { pane: m.workspace.focused() })`);
  await sleep(900);
  const early = [];
  for (const n of [2, 1]) { early.push((await figures(p)).length); await p.eval(`nextEntry(${n})`); await sleep(500); }
  early.push((await figures(p)).length);
  await p.eval(`nextEntry(0)`);
  await ready(p, 2);
  const both = await until(async () => { const l = await figures(p); return l.length === 2 && l.every((x) => x.ready) && l; });
  check(early.every((n) => !n) && !!both, `${tag}: two shown in a row wait together, then stand where the answer puts them`, { early, both: both && both.map((x) => x.top) });
}

/** What a page does with its height after it was first seen, and what the reader does to it. */
async function changingHeights(p, tag, w, h, touch) {
  const rows = (n) => Array.from({ length: n }, (_, i) => `<div style="height:44px">Row ${i + 1}</div>`).join("");
  const talk = Array.from({ length: 3 }, (_, i) => ({ q: `Question ${i}`, answer: "The shelf is cut first, and the door goes on last. ".repeat(12) }));
  const show = (title, html) => chat(title, [...talk, { q: "Show me.", steps: [{ show: "v", title, html }], answer: `Here it is:\n\n${place("v")}\n\nThat is all of it.` }]);
  const view = () => p.eval(`(() => { const c = document.querySelector('${PANE}'); return { gap: Math.max(0, Math.round(c.scrollHeight - c.clientHeight - c.scrollTop)), reading: c.hasAttribute('data-reading') }; })()`);
  const press = async (x, y) => {
    if (touch) await p.tap(x, y);
    else await p.mouse(x, y);
    await sleep(700);
  };
  const inPage = (dx, dy) => p.eval(`(() => { const r = document.querySelector('${PANE} .ivis iframe').getBoundingClientRect(); return [r.x + ${dx}, r.y + ${dy}]; })()`);

  // A part of the page the reader opens is theirs to see.
  let s = await show("Lots", `<p style="margin:0;height:40px">Three lots are open.</p><details><summary style="height:44px">Show every lot</summary>${rows(6)}</details>`);
  await open(p, s);
  await ready(p);
  await sleep(1800);
  const [shut] = await figures(p);
  await press(...(await inPage(70, 62)));
  let [f] = await figures(p), v = await view();
  check(f.body >= shut.body + 260 && Math.abs(f.top - shut.top) <= 1 && !f.more && v.reading, `${tag}: a part the reader opens in a page is seen whole, and the page opens downward`, { shut, f, v });
  await press(...(await inPage(70, 62)));
  [f] = await figures(p);
  v = await view();
  check(f.body === shut.body && Math.abs(f.top - shut.top) <= 1 && v.gap <= 1 && !v.reading, `${tag}: …closed again, the chat is as it was and goes on at its end`, { shut, f, v });

  // The same for somebody who scrolled to it and reads there. What a press opens is seen whole also when it
  // opens before the finger or the button is up, and so are the rows a slider adds while it is moved.
  const long = (title, html) => chat(title, [...talk, { q: "Show me.", steps: [{ show: "v", title, html }], answer: ["Here it is:", place("v"), ...talk.concat(talk).map((t) => t.answer)].join("\n\n") }]);
  const read = async (at) => {
    await sleep(900);
    await p.eval(`(() => { const c = document.querySelector('${PANE}'); c.dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true })); c.scrollTop += c.querySelector('.ivis').getBoundingClientRect().top - c.getBoundingClientRect().top - ${at}; })()`);
    await sleep(1900);
    return (await figures(p))[0];
  };
  const finger = (type, x, y) => p.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
  const button = (type, x, y) => p.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: 1, clickCount: 1 });
  const down = (x, y) => (touch ? finger("touchStart", x, y) : button("mousePressed", x, y));
  const move = (x, y) => (touch ? finger("touchMove", x, y) : button("mouseMoved", x, y));
  const up = (x, y) => (touch ? finger("touchEnd") : button("mouseReleased", x, y));
  s = await long("Pressed", `<p style="margin:0;height:100px">Three lots are open.</p><button id="b" style="height:44px">Show every lot</button><div id="m" hidden>${rows(6)}</div><script>b.onpointerdown = () => { m.hidden = !m.hidden; }</script>`);
  await open(p, s);
  await ready(p);
  const small = await read(60);
  let spot = await inPage(50, 122);
  await down(...spot);
  await sleep(160);
  await up(...spot);
  await sleep(700);
  [f] = await figures(p);
  v = await view();
  check(f.body >= small.body + 260 && Math.abs(f.top - small.top) <= 1 && !f.more && v.reading, `${tag}: a part that opens on the press, not on the click, is seen whole too`, { small, f, v });
  s = await long("Slider", `<input id="r" type="range" min="1" max="12" value="1" style="display:block;width:100%;height:44px;margin:0"><div id="m">${rows(1)}</div><script>r.oninput = () => { m.innerHTML = Array.from({ length: +r.value }, (_, i) => '<div style="height:44px">Row ' + (i + 1) + '</div>').join(''); }</script>`);
  await open(p, s);
  await ready(p);
  const first = await read(60);
  spot = await inPage(8, 22);
  await down(...spot);
  for (let i = 1; i <= 12; i++) { await move(spot[0] + i * 12, spot[1]); await sleep(40); }
  await sleep(300);
  [f] = await figures(p);
  check(f.body >= first.body + 88 && f.frame.h === f.body && Math.abs(f.top - first.top) <= 1 && !f.more, `${tag}: …and what a slider adds, while it is still held`, { first, f });
  await up(spot[0] + 144, spot[1]);

  // A row more for every press: the same step each time is not a page growing with its frame.
  s = await long("Rows", `<button id="b" style="height:44px;display:block">Add a row</button><div id="m"></div><script>b.onclick = () => m.insertAdjacentHTML('beforeend', '<div style="height:44px">Row</div>');</script>`);
  await open(p, s);
  await ready(p);
  await read(60);
  spot = await inPage(40, 22);
  for (let i = 0; i < 8; i++) { await down(...spot); await up(...spot); await sleep(260); }
  await sleep(400);
  [f] = await figures(p);
  check(f.body >= 44 * 9 && !f.more, `${tag}: a page that gets a row with every press shows them all`, f);

  // More room for the chat (a taller window, the phone turned upright): a tall page takes it, also from under a reader.
  await p.viewport(w, 480, touch, touch ? 2.625 : 1);
  s = await long("Nine rows", rows(9));
  await open(p, s);
  await ready(p);
  const low = await read(10);
  await p.viewport(w, h, touch, touch ? 2.625 : 1);
  await sleep(900);
  [f] = await figures(p);
  check(low.more?.text === "Show all" && low.body < 300 && f.body >= 396 && !f.more, `${tag}: a page cut in a low window is whole in a taller one`, { low, f });
  if (touch) {
    await p.viewport(h, w, true, 2.625);
    s = await long("Turned", `<p style="margin:0;font:16px/24px sans-serif">${"Lot four is the closest one to the gate and it opens at four on market days. ".repeat(18)}</p>`);
    await open(p, s);
    await ready(p);
    const wide = await read(10);
    await p.viewport(w, h, true, 2.625);
    await sleep(1200);
    [f] = await figures(p);
    check(!!wide.more && f.frame.h > wide.frame.h && f.body === f.frame.h && !f.more, `${tag}: …and one read sideways, once the phone is upright`, { wide, f });
  }

  // "Show all" opens it where it is, also low in the window.
  s = await long("Grows", `<p style="margin:0;height:100px">Lots</p><script>setTimeout(() => document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(rows(9))}), 4200)</script>`);
  await open(p, s);
  await ready(p);
  const foot = await read((await p.eval(`document.querySelector('${PANE}').clientHeight`)) - 240);
  await until(async () => (await figures(p))[0].more, 5000);
  await press(...(await p.eval(`(() => { const r = document.querySelector('${PANE} .ivis-more').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`)));
  [f] = await figures(p);
  check(f.body >= 496 && Math.abs(f.top - foot.top) <= 1, `${tag}: "Show all" low in the window opens a visual downward from where it is`, { foot, f });

  // Drawn long after it was opened, with nobody reading: its room is made then.
  s = await show("Late numbers", `<div id="x">Loading the numbers</div><script>setTimeout(() => { x.innerHTML = ${JSON.stringify(rows(7))}; }, 2600)</script>`);
  await open(p, s);
  await ready(p);
  await sleep(1200);
  const [strip] = await figures(p);
  f = await until(async () => { const [x] = await figures(p); return x.body >= 308 && x; }, 5000);
  v = await view();
  check(strip.body < 60 && !!f && !f.more && v.gap <= 1, `${tag}: a page that fills in late gets its room, the chat still at its end`, { strip, f: f || (await figures(p)), v });

  // One that keeps changing its height never moves the chat to and fro, also when it claims to be pressed, and its button does not blink.
  s = await show("Live", '<div id="x" style="height:180px;background:#234">A live reading</div><script>let n = 0; setInterval(() => x.style.height = (n++ % 2 ? 180 : 300) + "px", 300); setInterval(() => parent.postMessage({ tessera: "hand", tap: true, word: name }, "*"), 60)</script>');
  await open(p, s);
  await ready(p);
  await sleep(2200);
  const changes = (ms) => p.eval(`new Promise(done => { const e = document.querySelector('${PANE} .ivis'), seen = []; const end = performance.now() + ${ms}; (function f() { const k = Math.round(e.querySelector('.ivis-body').getBoundingClientRect().height) + (e.querySelector('.ivis-more')?.textContent.trim() ?? ''); if (seen.at(-1) !== k) seen.push(k); if (performance.now() < end) requestAnimationFrame(f); else done(seen); })(); })`);
  let seen = await changes(1500);
  v = await view();
  check(seen.length === 1 && v.gap <= 1 && !v.reading, `${tag}: a page that keeps changing its height stands still, the chat at its end`, { seen, v });
  await p.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: w / 2, y: h / 3, deltaX: 0, deltaY: -60 });
  await sleep(500);
  seen = await changes(1500);
  check(seen.length === 1, `${tag}: …also for somebody reading`, seen);

  // One that hides itself for a moment to redraw is not cut to the part placed over it.
  s = await show("Redraws", `<div style="position:absolute;top:8px;right:8px">Now</div><div style="height:220px;background:#234">Four lots</div><script>const b = document.body.style; setInterval(() => { b.display = 'none'; setTimeout(() => b.display = '', 250); }, 900)</script>`);
  await open(p, s);
  await ready(p);
  await sleep(700);
  seen = await p.eval(`new Promise(done => { const b = document.querySelector('${PANE} .ivis-frame-box'), seen = [], end = performance.now() + 2400; (function f() { const h = b.offsetHeight; if (seen.at(-1) !== h) seen.push(h); if (performance.now() < end) requestAnimationFrame(f); else done(seen); })(); })`);
  check(seen.length === 1 && seen[0] >= 220, `${tag}: a page that hides itself for a moment keeps its height`, seen);

  // Measured while the phone's keyboard was open: it takes the room that comes back.
  if (touch) {
    await p.viewport(w, h - 340, true, 2.625);
    s = await show("Tall rows", rows(12));
    await open(p, s);
    await ready(p);
    await sleep(1800);
    const [cut] = await figures(p);
    await p.viewport(w, h, true, 2.625);
    await sleep(700);
    [f] = await figures(p);
    check(cut.body < 420 && f.body >= 528 && !f.more, `${tag}: a page first drawn over the open keyboard is whole once it closes`, { cut, f });
  }

  // A page that claims the reader's hand all the time holds nothing up.
  s = await show("Clock", '<div style="height:220px;background:#243">A page with a clock</div><script>setInterval(() => parent.postMessage({ tessera: "hand", tap: true }, "*"), 60)</script>');
  await open(p, s);
  await ready(p);
  await sleep(1200);
  await p.eval(`document.querySelector('.pane.focused :is(textarea, [contenteditable=true])').focus()`);
  await p.send("Input.insertText", { text: "And how far is lot B from the gate?" });
  await sleep(200);
  await p.eval(`document.querySelector('.pane.focused button[aria-label^="Send"]').click()`);
  const ends = [];
  for (let i = 0; i < 6; i++) { await sleep(500); ends.push((await view()).gap); }
  check(ends.every((g) => g <= 40) && ends.at(-1) <= 1, `${tag}: whatever a page says, a sent message and its answer stay in view`, ends);
}

/** A wheel or a finger on a page at the end of the chat moves the chat like anywhere else (the page keeps their events). */
async function overAPage(p, tag, touch) {
  const talk = Array.from({ length: 4 }, (_, i) => ({ q: `Question ${i}`, answer: "The shelf is cut first, and the door goes on last. ".repeat(12) }));
  const s = await chat("Over a page", [...talk, { q: "Show me.", steps: [{ show: "v", title: "Where to park", html: pages.parking }], answer: `Four places:\n\n${place("v")}` }]);
  await open(p, s);
  await ready(p);
  await sleep(900);
  const gap = () => p.eval(`(() => { const c = document.querySelector('${PANE}'); return Math.round(c.scrollHeight - c.clientHeight - c.scrollTop) || 0; })()`);
  const at = await p.eval(`(() => { const r = [...document.querySelectorAll('${PANE} .ivis-frame')].at(-1).getBoundingClientRect(), v = document.querySelector('${PANE}').getBoundingClientRect();
    return { x: Math.round((r.left + r.right) / 2), y: Math.round((Math.max(r.top, v.top) + Math.min(r.bottom, v.bottom)) / 2) }; })()`);
  const was = await gap();
  const moves = async (...by) => {
    for (const dy of by) {
      if (touch) {
        const finger = (type, y) => p.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: at.x, y }] });
        await finger("touchStart", at.y);
        for (let i = 1; i <= 8; i++) { await finger("touchMove", at.y - (dy * i) / 8); await sleep(16); }
        await finger("touchEnd");
      } else await p.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: at.x, y: at.y, deltaX: 0, deltaY: dy });
      await sleep(60);
    }
    await sleep(700);
    return gap();
  };
  if (!touch) await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y });
  const first = await moves(-200);
  check(was <= 1 && first > 120, `${tag}: ${touch ? "a swipe" : "the wheel"} over a page at the end scrolls the chat`, { was, first });
  await p.shot(`${SHOTS}/shown-over-${tag}.png`);
  await p.eval(`document.querySelector('${PANE}').focus()`);
  await p.key("End");
  await sleep(500);
  const back = await gap();
  const small = await moves(-30, -30, -30, -30);
  check(back <= 1 && small > 60, `${tag}: …also in small moves`, { back, small });
}

async function failuresAndIds(p, tag) {
  let s = await chat("Failed", [{ q: "Show me the shed.", steps: [{ fail: "this chat has too many whiteboards", title: "Garden shed" }, { share: { name: "shed.png", mime: "image/png", data: landscape(), width: 1280, height: 800 } }], answer: "With the door closed." }]);
  await open(p, s);
  await p.waitFor(`document.querySelector('${PANE} .shared-media img')?.complete`, 10000);
  let text = await words(p);
  check(!EXCUSES.test(text) && !(await p.eval(`!!document.querySelector('${PANE} .board-card')`)) && !text.includes("Garden shed"), `${tag}: a showing that failed is a step of the work, not a card`, text.slice(0, 200));
  s = await chat("No such", [{ q: "Show me.", answer: `Before.\n\n${"```visual\nwb_doesnotexist\n```"}\n\nAfter.` }]);
  await open(p, s);
  await sleep(1200);
  text = await words(p);
  const gap = await p.eval(`(() => { const [a, b] = [...document.querySelectorAll('${PANE} .md-answer p')]; return Math.round(b.getBoundingClientRect().top - a.getBoundingClientRect().bottom); })()`);
  check(!/wb_doesnotexist/.test(text) && !(await p.eval(`!!document.querySelector('${PANE} pre, ${PANE} .ivis')`)) && gap <= 32, `${tag}: a block naming nothing leaves nothing, no code and no hole`, { gap, text: text.slice(0, 120) });
}

async function files(p, tag) {
  const share = (f) => chat(f.name, [{ q: "Send it.", steps: [{ share: f }], answer: "There you go." }]);
  const media = () => p.eval(`(() => { const m = document.querySelector('${PANE} .shared-media'); if (!m) return null; const f = m.querySelector('.media-frame')?.getBoundingClientRect(), i = m.querySelector('img,video,audio');
    return { kind: m.dataset.media, w: f && Math.round(f.width), h: f && Math.round(f.height), el: i?.tagName, src: i?.getAttribute('src')?.slice(0, 5), done: i?.tagName === 'IMG' ? i.naturalWidth > 0 : i?.readyState > 0, save: Math.round(m.querySelector('.media-save')?.getBoundingClientRect().height ?? 0), text: m.innerText, download: !!m.querySelector('.shared-file-get') }; })()`);
  const seen = (want) => until(async () => { const m = await media(); return m?.done && (!want || want(m)) ? m : null; });
  let s = await share({ name: "hills.jpg", mime: "image/jpeg", data: portrait(), width: 900, height: 1200 });
  await open(p, s);
  const early = await until(() => p.eval(`(() => { const f = document.querySelector('${PANE} .media-frame')?.getBoundingClientRect(); return f && { w: Math.round(f.width), h: Math.round(f.height) }; })()`));
  let m = await seen();
  const col = await p.eval(`document.querySelector('${PANE} .msg-assistant').clientWidth`);
  check(m?.kind === "picture" && m.src === "blob:" && Math.abs(m.w / m.h - 0.75) < 0.01 && m.w <= col && m.h > 300 && !m.download, `${tag}: a shared portrait photo is seen in its own shape`, m);
  check(!!early && Math.abs(early.h - m?.h) <= 1, `${tag}: …in a frame that was there from the start`, { early, m });
  await p.eval(`document.querySelector('${PANE} .shared-media-open').click()`);
  check(!!(await until(() => p.eval(`!!document.querySelector('.lightbox img, .lb img, [class*="lightbox"] img')`))), `${tag}: a tap opens it in the picture viewer`);
  await p.key?.("Escape");
  await p.eval(`__mod('lib/viewer.ts').then(m => m.closeViewer())`);
  // (In a browser a tap and Save are all there is to do with it. The app's menu, with other apps to open it: `video`.)
  check(m?.save >= (tag === "phone" ? 44 : 32) && !(await p.eval(`!!document.querySelector('${PANE} .shared-media-more')`)), `${tag}: Save is in sight, and no menu that has nothing more to offer`, { save: m?.save });

  s = await share({ name: "page.png", mime: "image/png", data: landscape() });
  await open(p, s);
  m = await seen();
  check(m?.done && m.h > 100 && m.w <= col, `${tag}: a picture whose size the server didn't say is seen too`, m);
  const around = await p.eval(`(() => { const f = document.querySelector('${PANE} .media-frame'), i = f.querySelector('img').getBoundingClientRect(), r = f.getBoundingClientRect(), c = getComputedStyle(f); return { shape: r.width / r.height, left: i.left - r.left, bg: c.backgroundColor, border: c.borderTopWidth, col: r.left - document.querySelector('${PANE} .msg-assistant').getBoundingClientRect().left }; })()`);
  check(Math.abs(around.shape - 1.6) < 0.02 && around.left === 0 && around.border === "0px" && /, 0\)$|transparent/.test(around.bg) && Math.abs(around.col) <= 1, `${tag}: …in its own shape at the left edge, with no box around it`, around);
  // The same frame when it is shown the next time: the picture's own shape is remembered.
  await open(p, await chat("Else", [{ q: "Hi", answer: "Hello." }]));
  await open(p, s);
  m = await seen((x) => Math.abs(x.w / x.h - 1.6) < 0.02);
  check(!!m, `${tag}: …in its own shape from the next time on`, m ?? (await media()));

  s = await share({ name: "run.webm", mime: "video/webm", data: clip() });
  await open(p, s);
  m = await seen();
  check(m?.el === "VIDEO" && m.src === "blob:" && await p.eval(`!document.querySelector('${PANE} video').controls && document.querySelector('${PANE} .media-frame .vp-big').getBoundingClientRect().height >= 44`), `${tag}: a video has its player in place, the app's own`, m);
  s = await share({ name: "note.ogg", mime: "audio/ogg", data: sound() });
  await open(p, s);
  m = await seen();
  check(m?.kind === "audio" && /\d:\d\d \/ \d:\d\d/.test(m.text) && await p.eval(`document.querySelector('${PANE} .shared-audio-play').getBoundingClientRect().height >= 44`), `${tag}: a recording has a player with its length`, m);

  // One player at a time.
  s = await chat("Two players", [{ q: "Send both.", steps: [{ share: { name: "walk.webm", mime: "video/webm", data: clip() } }, { share: { name: "memo.ogg", mime: "audio/ogg", data: sound() } }], answer: "Both." }]);
  await open(p, s);
  await p.waitFor(`document.querySelector('${PANE} video')?.readyState > 0 && document.querySelector('${PANE} audio')?.readyState > 0`, 10000);
  const playing = () => p.eval(`[...document.querySelectorAll('${PANE} video, ${PANE} audio')].filter(m => !m.paused).map(m => m.tagName).join()`);
  // Looping, so neither stops on its own.
  await p.eval(`(() => { for (const m of document.querySelectorAll('${PANE} video, ${PANE} audio')) m.loop = true; return document.querySelector('${PANE} video').play(); })()`);
  await p.eval(`document.querySelector('${PANE} .shared-audio-play').click()`);
  await sleep(300);
  const heard = await playing();
  await p.eval(`document.querySelector('${PANE} video').play()`);
  await sleep(300);
  check(heard === "AUDIO" && (await playing()) === "VIDEO", `${tag}: starting one player pauses the other`, { heard, then: await playing() });

  const reads = async (id) => ((await listed("/__mock/file-reads"))[id] ?? 0);
  s = await share({ name: "hour.webm", mime: "video/webm", data: clip(), size: 40 << 20 });
  await open(p, s);
  const id = Object.values(s.files)[0];
  await p.waitFor(`document.querySelector('${PANE} .vp-big')`, 8000);
  await sleep(600);
  const row = await p.eval(`(() => { const m = document.querySelector('${PANE} .shared-media'), b = m.querySelector('.vp-big'), r = b.getBoundingClientRect(), f = m.querySelector('.media-frame').getBoundingClientRect(); return { frame: f.width / f.height, tall: Math.round(f.height), name: m.querySelector('.media-name').textContent, facts: m.querySelector('.media-facts').textContent, button: Math.min(r.width, r.height), label: b.getAttribute('aria-label') }; })()`);
  check(Math.abs(row.frame - 16 / 9) < 0.02 && row.tall > 150 && row.button >= 44 && row.label === "Play hour.webm" && row.name === "hour.webm" && /^4\d(\.\d)? MB$/.test(row.facts) && (await reads(id)) === 0, `${tag}: a big video is a frame with its name and size, and waits for a tap`, { row, reads: await reads(id) });
  await p.eval(`document.querySelector('${PANE} .vp-big').click()`);
  check(!!(await until(async () => (await reads(id)) > 0)), `${tag}: …and is fetched then`);
  m = await seen();
  check(m?.el === "VIDEO" && m.h > 100, `${tag}: …and plays at its size`, m);
  s = await share({ name: "report.pdf", mime: "application/pdf", size: 214000 });
  await open(p, s);
  check(!!(await until(() => p.eval(`!!document.querySelector('${PANE} .shared-file .shared-file-get')`))) && !(await media()), `${tag}: a document keeps its card with Download`);
  s = await share({ name: "broken.png", mime: "image/png", data: "AAAA", size: 3 });
  await open(p, s);
  check(!!(await until(() => p.eval(`!!document.querySelector('${PANE} .shared-file .shared-file-get')`))), `${tag}: a picture this device can't read falls back to its card`);
}

/** A picture on a board: Enlarge is the viewer a tap opens, not a second page that shows it no larger. */
async function enlargedPicture(p, tag) {
  const s = await chat("Map", [{ q: "Show me the map.", steps: [{ show: "map", title: "Parking map", image: landscape() }], answer: `Here:\n\n${place("map")}` }]);
  await open(p, s);
  await p.waitFor(`document.querySelector('${PANE} .ivis-image img')?.complete`, 10000);
  const card = await p.eval(`(() => { const i = document.querySelector('${PANE} .ivis-image img'); return { w: i.getBoundingClientRect().width, src: i.src }; })()`);
  await p.eval(`document.querySelector('${PANE} .ivis .figure-open').click()`);
  const seen = await until(() => p.eval(`(() => { const i = document.querySelector('.lightbox-view .lb-img.ready'); return i && { w: i.getBoundingClientRect().width, same: i.src === ${JSON.stringify(card.src)}, page: !!document.querySelector('.inline-full') }; })()`), 4000);
  check(seen && !seen.page && seen.same && seen.w >= card.w - 1, `${tag}: Enlarge opens a picture in the viewer, as a tap does`, { card: Math.round(card.w), seen });
  await p.eval(`__mod('lib/viewer.ts').then(m => m.closeViewer())`);
}

/**
 * Enlarged it is the same page, however it is looked at. Where the engine can't move a running page there is a copy:
 * what the page says about how it is looked at reaches that, and only a short plain text does; never by way of an address.
 */
async function lookedAt(p, tag) {
  await p.eval(`(() => { window.__move = Object.getOwnPropertyDescriptor(Element.prototype, 'moveBefore'); })()`);
  for (const copy of [false, true]) for (const [view, kept] of [["2,0.5,1.2", true], ["a&b c", false]]) {
    await p.eval(copy ? `delete Element.prototype.moveBefore` : `!!window.__move`);
    const s = await chat("Looked at", one(`<p id="x" style="height:120px;margin:0">A model</p><script>if (document.documentElement.dataset.view) x.style.height = document.documentElement.dataset.view === ${JSON.stringify(view)} && !window.name ? '320px' : '500px'; parent.postMessage({ tessera: 'view', view: ${JSON.stringify(view)} }, '*')</script>`));
    await open(p, s);
    await ready(p);
    await p.eval(`document.querySelector('${PANE} .ivis .figure-open').click()`);
    await until(() => p.eval(`!!document.querySelector('.inline-full .ivis-frame-box.ready')`));
    await sleep(300);
    const src = await p.eval(`document.querySelector('.inline-full .ivis-frame-box.ready iframe')?.src`), pages = (await inFrames(p, s.boards.v, "x.offsetHeight")).sort();
    const want = copy ? [120, kept ? 320 : 120] : [120];
    check(!!src && pages.join() === want.join() && !/view/.test(new URL(src).search), `${tag}: ${!copy ? "enlarged it is the page of the chat itself" : `the enlarged copy ${kept ? "is told how the card was looked at, not in its address" : "is told nothing that isn't a short plain text"}`}`, { src, pages });
    await p.eval(`document.querySelector('.reader-back').click()`);
  }
  await p.eval(`!!Object.defineProperty(Element.prototype, 'moveBefore', window.__move)`);
}

/** Bytes and frames only near what is seen. */
async function onlyNear(p, tag) {
  const steps = Array.from({ length: 12 }, (_, i) => ({ q: `Photo ${i}`, steps: [{ share: { name: `p${i}.jpg`, mime: "image/jpeg", data: portrait(), width: 900, height: 1200 } }], answer: "Next." }));
  const s = await chat("Many photos", steps);
  await open(p, s);
  await p.waitFor(`document.querySelector('${PANE} .shared-media img')`, 10000);
  await sleep(900);
  const r = await listed("/__mock/file-reads");
  const ids = Object.values(s.files), read = ids.filter((id) => r[id]);
  check(read.length > 0 && read.length <= 6 && read.includes(ids.at(-1)) && !read.includes(ids[0]), `${tag}: only the pictures near what is seen are fetched`, { read: read.length, of: ids.length });
}

run(async () => {
  for (const [tag, w, h, touch, dpr] of [["phone", 412, 915, true, 2.625], ["desktop", 1440, 900, false, 1]]) {
    await mock("/__mock/reset");
    const p = await device();
    await p.viewport(w, h, touch, dpr);
    await signIn(p, `Shown ${tag}`);
    await p.waitFor(`__mod('lib/store.ts').then(m => !!m.state.server)`);
    await pagesOfEveryShape(p, tag, w, h);
    await placesOverTurns(p, tag);
    await whileItRuns(p, tag);
    await overAPage(p, tag, touch);
    await changingHeights(p, tag, w, h, touch);
    await failuresAndIds(p, tag);
    await files(p, tag);
    await enlargedPicture(p, tag);
    await lookedAt(p, tag);
    await onlyNear(p, tag);
    await p.shot(`${SHOTS}/shown-${tag}.png`).catch(() => {});
    check(!p.errors.length, `${tag}: no page errors`, p.errors.slice(0, 5));
    await p.close();
  }
  finish();
});
