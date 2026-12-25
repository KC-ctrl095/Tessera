// Videos an agent shares, watched and saved right in the chat: the facts before it
// plays, real numbers while it loads, one player for every device, full screen and back, and
// saving that goes on after a lost connection and never asks twice for what is here. On a phone
// and on a desktop, in a browser and with the apps' own commands stubbed. Synthetic content only.
import { APP, MOCK, SHOTS, check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";
import { clip, landscape, ridge, sound, trail } from "../../dev/draw-fixture.mjs";

const PANE = ".pane.focused .transcript";
const V = `${PANE} .shared-media`;
const PIECE = 512 << 10;
const RIDGE = { name: "ridge-flight.webm", mime: "video/webm", data: ridge() };
const TOLD = { width: 480, height: 270, duration_ms: 8000, sound: "opus" };
const until = async (fn, ms = 8000) => {
  for (const end = Date.now() + ms; ; await sleep(60)) {
    const v = await fn();
    if (v || Date.now() > end) return v;
  }
};
const listed = async (path) => (await fetch(MOCK + path)).json();
const asked = async (id) => (await listed("/__mock/file-asked"))[id] ?? { offsets: [], most: 0 };
const pace = (o = {}) => mock("/__mock/file-pace", o);
const share = (title, ...files) => mock("/__mock/draw-chat", { title, turns: [{ q: "Send it.", steps: files.map((share) => ({ share })), answer: "There you go." }] });
async function open(p, s, opts = "pane: m.workspace.focused()") {
  await p.eval(`__mod('lib/workspace.ts').then(m => { m.openSession('${s.session.id}', { ${opts} }) })`);
  await p.waitFor(`document.querySelector('${PANE} .shared-media, ${PANE} .shared-file')`, 15000);
}
/** What the i-th one looks like now. */
const look = (p, i = 0) => p.eval(`(() => {
  const m = document.querySelectorAll('${V}')[${i}]; if (!m) return null;
  const q = (s) => m.querySelector(s), r = (e) => { if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.x, y: b.y, w: Math.round(b.width), h: Math.round(b.height), cx: b.x + b.width / 2, cy: b.y + b.height / 2 }; };
  const v = q('video, audio'), on = (e) => !!e && e.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  return { frame: r(q('.media-frame')), line: r(q('.media-line')), name: q('.media-name')?.textContent, facts: q('.media-facts')?.textContent, save: q('.media-save')?.dataset.save, saveBox: r(q('.media-save')), word: on(q('.media-word')) ? q('.media-word').textContent : '',
    big: r(q('.vp-big')), length: q('.vp-length')?.textContent, bar: on(q('.vp-bar')), scrub: r(q('.scrub')), part: q('.vp-part')?.style.transform, ready: v?.readyState ?? 0, src: v?.getAttribute('src')?.slice(0, 5) ?? null, paused: v?.paused, t: v?.currentTime, dur: v?.duration, rate: v?.playbackRate, muted: v?.muted, volume: v?.volume,
    full: q('.vp')?.dataset.full ?? null, fs: !!document.fullscreenElement, time: q('.vp-time')?.innerText, silent: !!q('.vp-none'), more: r(q('.shared-media-more')), controls: !!v?.controls };
})()`);
const ready = (p, i = 0) => until(async () => { const l = await look(p, i); return l?.ready > 1 ? l : null; }, 12000);
const press = (p, sel, i = 0) => p.eval(`document.querySelectorAll('${V}')[${i}].querySelector(${JSON.stringify(sel)}).click()`);
const center = (p, i = 0) => p.eval(`document.querySelectorAll('${V}')[${i}].scrollIntoView({ block: 'center' })`).then(() => sleep(250));
const finger = (p, type, x, y) => p.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
const drag = async (p, x0, y, x1) => {
  await finger(p, "touchStart", x0, y);
  for (let k = 1; k <= 10; k++) { await finger(p, "touchMove", x0 + ((x1 - x0) * k) / 10, y); await sleep(16); }
};
const doubleTap = async (p, x, y) => {
  for (const k of [0, 1]) {
    await finger(p, "touchStart", x, y); await sleep(30); await finger(p, "touchEnd");
    if (!k) await sleep(70);
  }
};
const facts = (p, re, ms) => until(async () => re.test((await look(p))?.facts ?? "") || null, ms);

/** What is said before it plays, and that nothing moves when it arrives. */
async function before(p, tag, w) {
  await pace({ ms: 500 });
  let s = await share("Ridge", { ...RIDGE, ...TOLD });
  await open(p, s);
  const first = await until(async () => { const l = await look(p); return l?.frame && l.big ? l : null; });
  check(first?.ready === 0 && first.length === "0:08" && /^0:08 · 480 × 270 · \d+ KB$/.test(first.facts) && first.name === RIDGE.name && Math.abs(first.frame.w / first.frame.h - 16 / 9) < 0.02,
    `${tag}: shape, play button, length and facts are there before the video is`, first);
  const l = await ready(p);
  await sleep(300);
  const pic = await p.eval(`(() => { const c = document.createElement('canvas'); c.width = 48; c.height = 27; const g = c.getContext('2d'); g.drawImage(document.querySelector('${V} video'), 0, 0, 48, 27); const d = g.getImageData(0, 0, 48, 27).data; let hi = 0, lo = 255; for (let i = 0; i < d.length; i += 4) { hi = Math.max(hi, d[i]); lo = Math.min(lo, d[i]); } return hi - lo; })()`);
  check(l && pic > 60 && l.paused && !l.bar && !l.controls, `${tag}: its first picture shows, with the play button on it and no controls yet`, { pic, l });
  check(l && Math.abs(l.frame.h - first.frame.h) < 1 && Math.abs(l.line.h - first.line.h) < 1 && l.line.h >= 48 && l.line.h <= 56, `${tag}: nothing moved when it arrived`, { was: first.frame, now: l?.frame, line: l?.line });
  check(l.saveBox.w >= (tag === "phone" ? 44 : 36) && l.saveBox.h >= (tag === "phone" ? 44 : 32) && l.saveBox.x + l.saveBox.w <= w && l.word === "Save", `${tag}: Save is there to see, not in a menu`, { save: l.saveBox, word: l.word });
  // An older server says nothing: the video tells, and it is known the next time.
  await pace();
  s = await share("Untold", { ...RIDGE, name: "untold.webm" });
  await open(p, s);
  check(await facts(p, /^0:08 · 480 × 270 · /), `${tag}: length and size are learned from the video when the server didn't say them`, await look(p));
  await pace({ ms: 1500 });
  // (What the line says first. A moment later, when the video takes a while, it says how much of it is here.)
  const { identifier } = await p.send("Page.addScriptToEvaluateOnNewDocument", { source: `new MutationObserver(() => { window.firstFacts ??= document.querySelector('${V} .media-facts')?.textContent; }).observe(document, { childList: true, subtree: true, characterData: true })` });
  await p.reload(500);
  await p.waitFor(`document.querySelector('${V} .media-frame')`, 15000);
  const again = await until(async () => { const l = await look(p); return l?.big ? l : null; });
  const said = await p.eval(`window.firstFacts`);
  check(again?.ready === 0 && /^0:08 · 480 × 270 · /.test(said) && again.length === "0:08", `${tag}: …and remembered`, { said, again });
  await p.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
  await pace();
  // One recorded in a browser doesn't say how long it is.
  await open(p, await share("No length", { name: "screen.webm", mime: "video/webm", data: clip() }));
  await ready(p);
  check(await facts(p, /^0:0[23] · 480 × 270 · /), `${tag}: a recording that doesn't know its own length gets one`, await look(p));
}

/** Pieces: several at a time, each once, real numbers, a lost connection. */
async function arriving(p, tag) {
  await pace({ ms: 700 });
  const size = 12 * PIECE - 1000;
  let s = await share("Bigger", { ...RIDGE, ...TOLD, name: "bigger.webm", size });
  let id = Object.values(s.files)[0];
  await open(p, s);
  const seen = new Set();
  let line = 0;
  await until(async () => { const l = await look(p); if (/ of /.test(l?.facts)) seen.add(l.facts); if (l?.part) line = Math.max(line, Number(/[\d.]+/.exec(l.part)[0])); return l?.ready > 1; }, 15000);
  const a = await asked(id);
  check([...seen].length >= 2 && [...seen].every((t) => /^\d(\.\d)? of 6\.0 MB$/.test(t)) && line > 0.2, `${tag}: while it loads the facts say how much is here, and a line grows`, { seen: [...seen], line });
  check(a.most === 4 && a.offsets.length === 12 && new Set(a.offsets).size === 12, `${tag}: four pieces at a time, each asked for once`, a);
  // Watched, then saved: nothing is read again.
  await pace();
  await p.eval(`window.__saved = []; const click = HTMLAnchorElement.prototype.click; const made = new Map(), url = URL.createObjectURL; URL.createObjectURL = (b) => { const u = url.call(URL, b); made.set(u, b); return u; }; HTMLAnchorElement.prototype.click = function () { if (this.download) { const b = made.get(this.href); window.__saved.push({ name: this.download, size: b.size, type: b.type }); } else click.call(this); }; 0`);
  const t0 = Date.now();
  await press(p, ".media-save");
  const saved = await until(() => p.eval(`window.__saved[0]`));
  check(saved?.name === "bigger.webm" && saved.size === size && saved.type === "video/webm" && (await asked(id)).offsets.length === 12, `${tag}: a video that was watched is saved from what is here`, { saved, ms: Date.now() - t0, asked: (await asked(id)).offsets.length });
  check(await facts(p, /^Saved in Downloads$/) && (await look(p)).save === "saved" && !(await p.eval(`!!document.querySelector('.toast')`)), `${tag}: the block says so, and no toast on top of it`, await look(p));

  // Gone in the middle, for a while.
  await pace({ ms: 400 });
  s = await share("Tunnel", { ...RIDGE, ...TOLD, name: "tunnel.webm", size: 16 * PIECE });
  id = Object.values(s.files)[0];
  await open(p, s);
  await until(async () => (await asked(id)).offsets.length >= 7);
  await fetch(`${MOCK}/__mock/drop?hard=1&for=2500`, { method: "POST" });
  const off = await facts(p, /^Offline · \d(\.\d)? of 8\.0 MB$/, 2500);
  check(!!off, `${tag}: without a connection the facts say so, with what is here`, await look(p));
  const back = await until(async () => { const l = await look(p); return l?.ready > 1 ? l : null; }, 20000);
  const b = await asked(id);
  // The four on their way when it broke are asked for again, no others.
  check(!!back && b.offsets.length <= 20 && new Set(b.offsets).size === 16, `${tag}: it goes on by itself, and only the lost pieces are asked for again`, { asked: b.offsets.length });
  // A piece the server stumbles over is tried again; a file that is gone is not.
  await pace({ fail: 2 });
  await open(p, await share("Stumble", { ...RIDGE, ...TOLD, name: "stumble.webm", size: 3 * PIECE }));
  check(!!(await ready(p)), `${tag}: a piece that failed is tried again`);
  await pace({ fail: 99, code: "not_found", message: "this file is no longer on the server" });
  await open(p, await share("Gone", { ...RIDGE, name: "gone.webm" }));
  const gone = await until(() => p.eval(`document.querySelector('${PANE} .shared-file')?.innerText`));
  check(/gone\.webm/.test(gone) && /Can.t play here/.test(gone), `${tag}: one that can't be had keeps its card, and says so shortly`, gone);
  await pace();
}

/** Save without watching: how far, stop, again, a lost connection, a failure. */
async function saving(p, tag) {
  await pace({ ms: 900 });
  const s = await share("Hour", { ...RIDGE, ...TOLD, name: "hour.webm", size: 80 * PIECE });
  const id = Object.values(s.files)[0];
  await open(p, s);
  await sleep(700);
  let l = await look(p);
  check(l.frame.h > 100 && l.big && l.length === "0:08" && /^0:08 · 480 × 270 · 40 MB$/.test(l.facts) && (await asked(id)).offsets.length === 0, `${tag}: a big video waits in its frame with name, length and size`, l);
  await p.shot(`${SHOTS}/video-waits-${tag}.png`);
  await press(p, ".media-save");
  check(await facts(p, /^\d+ of 40 MB/), `${tag}: saving says how much is here`, await look(p));
  l = await look(p);
  check(l.save === "downloading" && l.word === "Stop", `${tag}: the button stops it`, l);
  check(!!(await facts(p, /^\d+ of 40 MB · \d+ s left$/, 6000)), `${tag}: …and how long it still takes, when that is long`, await look(p));
  await press(p, ".media-save");
  await sleep(700);
  l = await look(p);
  const n = (await asked(id)).offsets.length;
  await sleep(1200);
  check(l.save === "ready" && /^0:08 · /.test(l.facts) && (await asked(id)).offsets.length === n && n < 80, `${tag}: a second tap stops it`, { l, n });
  await pace({ ms: 15 });
  await p.eval(`window.__saved = []`);
  await press(p, ".media-save");
  const saved = await until(() => p.eval(`window.__saved[0]`), 15000);
  const a = await asked(id);
  check(saved?.size === 80 * PIECE && a.offsets.length === 80 && new Set(a.offsets).size === 80, `${tag}: again goes on where it was`, { saved, asked: a.offsets.length });
  // Out of sight, a toast says it.
  await pace({ ms: 250 });
  const far = await share("Broken", { ...RIDGE, ...TOLD, name: "broken-off.webm", size: 70 * PIECE });
  await open(p, far);
  await press(p, ".media-save");
  await until(async () => (await asked(Object.values(far.files)[0])).offsets.length > 6);
  await pace({ fail: 99, code: "not_found", message: "This file is no longer on the server" });
  const wrong = await until(async () => { const x = await look(p); return x?.save === "error" ? x : null; });
  check(wrong && /no longer on the server/.test(wrong.facts) && wrong.word === "Save" && !(await p.eval(`!!document.querySelector('.toast')`)), `${tag}: a failure is said in the block, with Save beside it`, wrong);
  await pace();
}

async function byMouse(p, tag) {
  await open(p, await share("Mouse", { ...RIDGE, ...TOLD }));
  await ready(p);
  await center(p);
  let l = await look(p);
  await p.mouse(l.big.cx, l.big.cy);
  l = await until(async () => { const x = await look(p); return !x.paused && x.t > 0.2 ? x : null; });
  check(l?.bar && /^0:0\d \/ 0:08$/.test(l.time), `${tag}: a click plays it and brings the controls`, l);
  const { cx, cy, y } = l.frame;
  await p.mouse(cx, y + 40);
  check((await look(p)).paused, `${tag}: a click on the picture pauses`);
  await p.mouse(cx, y + 40);
  await sleep(100);
  check(!(await look(p)).paused, `${tag}: …and plays again`);
  // The controls leave, the mouse brings them back.
  await p.eval(`document.querySelector('${V} video').loop = true`);
  check(!!(await until(async () => !(await look(p)).bar, 5000)), `${tag}: the controls fade while it plays`);
  await p.move(cx + 5, cy); await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx + 20, y: cy });
  await sleep(250);
  check((await look(p)).bar, `${tag}: …and come back with the mouse`);
  l = await look(p);
  await p.mouse(l.scrub.x + l.scrub.w * 0.75, l.scrub.cy);
  await sleep(250);
  l = await look(p);
  check(l.t > 5.7 && l.t < 7.2 && !l.paused, `${tag}: a click on the bar goes there and it plays on`, l);
  // Keys: the player has them since its first press, nobody gives them to it.
  const key = async (k, code, n = 0) => { await p.key(k, code ?? k, 0, n); await sleep(120); return look(p); };
  l = await key(" ", "Space", 32);
  check(l.paused, `${tag}: Space pauses`, l);
  l = await key("k", "KeyK", 75);
  check(!l.paused, `${tag}: K plays`);
  await key("k", "KeyK", 75);
  await p.eval(`document.querySelector('${V} video').currentTime = 6`); await sleep(200);
  l = await key("ArrowLeft", "ArrowLeft", 37);
  check(Math.abs(l.t - 1) < 0.3, `${tag}: left goes 5 seconds back`, l.t);
  l = await key("ArrowRight", "ArrowRight", 39);
  check(Math.abs(l.t - 6) < 0.3, `${tag}: right goes 5 seconds on`, l.t);
  l = await key("ArrowDown", "ArrowDown", 40);
  check(Math.abs(l.volume - 0.9) < 0.01, `${tag}: down is quieter`, l.volume);
  l = await key("ArrowUp", "ArrowUp", 38);
  check(l.volume === 1, `${tag}: up is louder`, l.volume);
  l = await key("m", "KeyM", 77);
  check(l.muted, `${tag}: M turns the sound off`);
  await key("m", "KeyM", 77);
  await press(p, ".vp-speed");
  l = await look(p);
  check(l.rate === 1.25, `${tag}: a press on the speed makes it faster`, l.rate);
  // Full screen: by double click, F, the button; out by Escape, F, the button.
  const top = l.frame.y;
  l = await key("f", "KeyF", 70);
  l = (await until(async () => { const x = await look(p); return x.fs && x.full ? x : null; }, 3000)) ?? l;
  const box = await p.eval(`(() => { const v = document.querySelector('.vp.full'), r = v?.getBoundingClientRect(); return r && { w: r.width, h: r.height, iw: innerWidth, ih: innerHeight, buttons: [...v.querySelectorAll('.lb-bar > button')].map((b) => b.getAttribute('aria-label')).join(), says: v.innerText }; })()`);
  check(l.fs && l.full === "screen" && box?.w === box.iw && box.h === box.ih && /^Save .*,Close$/.test(box.buttons) && !box.says.includes(RIDGE.name), `${tag}: F fills the screen, with a picture's buttons, Save and Close, and no name on it`, { l, box });
  const crossed = await across(p);
  check(crossed?.where === "above" && !crossed.parts.length, `${tag}: …the buttons over the picture and the controls under it, none across its edge`, crossed);
  await p.shot(`${SHOTS}/video-full-${tag}.png`);
  await key("f", "KeyF", 70);
  l = await until(async () => { const x = await look(p); return !x.fs && !x.full ? x : null; }, 3000);
  await sleep(300);
  check(!!l && Math.abs((await look(p)).frame.y - top) < 2, `${tag}: F leaves it, and the chat is where it was`, { top, now: (await look(p)).frame.y });
  l = await look(p);
  await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx, y: l.frame.y + 40 });
  for (const n of [1, 2]) for (const type of ["mousePressed", "mouseReleased"]) await p.send("Input.dispatchMouseEvent", { type, x: cx, y: l.frame.y + 40, button: "left", clickCount: n });
  check(!!(await until(async () => (await look(p)).full, 3000)), `${tag}: a double click fills the screen`);
  await p.eval(`document.exitFullscreen()`);
  check(!!(await until(async () => !(await look(p)).full, 3000)), `${tag}: leaving it the browser's way is noticed`);
  // Where the page may not: the window is filled, Escape leaves.
  await p.eval(`Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, get: () => false })`);
  await press(p, '[aria-label="Full screen"]');
  await sleep(300);
  l = await look(p);
  const over = await p.eval(`(() => { const v = document.querySelector('.vp.full'), r = v.getBoundingClientRect(); return { w: r.width === innerWidth, h: r.height === innerHeight, top: [[5, 5], [innerWidth - 5, innerHeight - 5]].every(([x, y]) => v.contains(document.elementFromPoint(x, y))) }; })()`);
  check(l.full === "window" && !l.fs && over.w && over.h && over.top, `${tag}: where a page may not fill the screen, it fills the window`, { l, over });
  l = await key("Escape", "Escape", 27);
  check(!l.full && !(await p.eval(`document.querySelector('${V} .vp').hasAttribute('popover')`)), `${tag}: …and Escape leaves it`, l);
  await p.eval(`delete document.fullscreenEnabled`);
}

/** Only the keyboard: Play, then every control, also when they had faded. */
async function byKeys(p, tag) {
  await open(p, await share("Keys", { ...RIDGE, ...TOLD }));
  await ready(p);
  const at = () => p.eval(`(() => { const a = document.activeElement; return a.getAttribute('aria-label') ?? a.className; })()`);
  const tab = async () => { await p.key("Tab", "Tab", 0, 9); await sleep(80); return at(); };
  await p.eval(`document.querySelector('${V} video').loop = true; document.querySelector('${V} .vp').focus()`);
  const first = await tab();
  await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
  await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  let l = await until(async () => { const x = await look(p); return !x.paused && x.t > 0.1 ? x : null; });
  check(/^Play /.test(first) && l && /^Video: /.test(await at()), `${tag}: Enter on Play starts it, and the keyboard stays with the player`, { first, now: await at() });
  await p.key(" ", "Space", 0, 32); await sleep(120);
  check((await look(p)).paused, `${tag}: …so Space pauses it`);
  await p.key(" ", "Space", 0, 32);
  const faded = await until(async () => { const x = await look(p); return !x.bar && !x.paused; }, 6000);
  const seen = [];
  for (let k = 0; k < 6; k++) seen.push(await tab());
  check(faded && ["Pause", "Position", "Sound off", "Speed 1×", "Full screen"].every((n) => seen.includes(n)) && (await look(p)).bar, `${tag}: Tab brings the faded controls back and reaches each of them`, seen);
}

/** What plays goes on: past the edge of the page, and when the phone leaves the Wi-Fi. */
async function playsOn(p, tag) {
  await p.eval(`Object.defineProperty(navigator.connection, 'saveData', { configurable: true, get: () => !!window.__costly }); 0`);
  const costly = (on) => p.eval(`window.__costly = ${on}; navigator.connection.dispatchEvent(new Event('change')); 0`);
  await open(p, await share("Walk", { ...RIDGE, ...TOLD, size: 11 * PIECE, name: "walk.webm" }));
  await ready(p);
  await p.eval(`document.querySelector('${V} video').loop = true`);
  await press(p, ".vp-big");
  await until(async () => (await look(p)).t > 0.3);
  await costly(true);
  await sleep(500);
  let l = await look(p);
  check(!l.paused && l.src && l.t > 0.3, `${tag}: a video plays on when the connection begins to cost money`, l);
  await costly(false);
  await open(p, await mock("/__mock/draw-chat", { title: "Long", turns: [{ q: "Read it to me.", steps: [{ share: { name: "memo.ogg", mime: "audio/ogg", data: sound() } }], answer: "And this is what it says. ".repeat(500) }] }));
  await p.eval(`document.querySelector('${PANE}').dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true })); document.querySelector('${V}').scrollIntoView(); 0`);
  await ready(p);
  await p.eval(`document.querySelector('${V} audio').loop = true`);
  await press(p, ".shared-audio-play");
  await until(async () => !(await look(p)).paused);
  await p.eval(`document.querySelector('${PANE}').scrollTop = 1e6`);
  await sleep(9000);
  l = await look(p);
  const far = await p.eval(`document.querySelector('${PANE}').getBoundingClientRect().top - document.querySelector('${V}').getBoundingClientRect().bottom`);
  check(!l.paused && l.src && far > 900, `${tag}: a recording plays on when the reader scrolls away`, { far, l });
}

async function byFinger(p, tag) {
  const page = () => p.eval(`__mod('lib/workspace.ts').then(m => m.workspace.order().indexOf(m.workspace.focused()))`);
  await open(p, await share("Left", { name: "photo.png", mime: "image/png", data: landscape(), width: 1280, height: 800 }));
  await open(p, await share("Finger", { ...RIDGE, ...TOLD }), "beside: true");
  await sleep(700);
  await ready(p);
  await center(p);
  const at = await page();
  let l = await look(p);
  await p.tap(l.frame.cx, l.frame.y + 30);
  l = await until(async () => { const x = await look(p); return !x.paused && x.t > 0.1 ? x : null; });
  check(l?.bar, `${tag}: a tap on the picture plays it`, l);
  check(l.scrub.h >= 44 && l.scrub.w >= 80 && !l.time.includes("NaN"), `${tag}: the bar is easy to hit`, l.scrub);
  await p.eval(`document.querySelector('${V} video').loop = true`);
  await p.tap(l.frame.cx, l.frame.y + 24);
  await sleep(350);
  check(!(await look(p)).bar && !(await look(p)).paused, `${tag}: a tap puts the controls away and it plays on`, await look(p));
  await p.tap(l.frame.cx, l.frame.y + 24);
  check((await look(p)).bar, `${tag}: a tap brings them back`);
  // The cursor stands in the message box, as after typing: the tap moves it into the player as well, which shows the controls before the click.
  await p.tap(l.frame.cx, l.frame.y + 24);
  await sleep(350);
  await p.eval(`document.querySelector('.pane.focused .composer textarea').focus()`);
  const away_ = await look(p);
  await p.tap(l.frame.cx, l.frame.y + 24);
  await sleep(350);
  check(!away_.bar && (await look(p)).bar && !(await look(p)).paused, `${tag}: also when the cursor stands in the message box`, { before: away_.bar, after: await look(p) });
  l = await look(p);
  await p.tap(l.big.cx, l.big.cy);
  check((await look(p)).paused, `${tag}: the button in the middle pauses`);
  // Scrubbing sideways moves the video, never the tiles.
  await p.eval(`document.querySelector('${V} video').currentTime = 0`); await sleep(200);
  l = await look(p);
  const y = l.scrub.cy;
  await drag(p, l.scrub.x + l.scrub.w * 0.8, y, l.scrub.x + l.scrub.w * 0.25);
  const mid = await p.eval(`(() => ({ tip: document.querySelector('${V} .scrub-tip')?.textContent, x: Math.round(document.querySelector('.pane.focused').getBoundingClientRect().x) }))()`);
  await finger(p, "touchEnd");
  await sleep(500);
  l = await look(p);
  check((await page()) === at && Math.abs(mid.x) < 12 && /^0:0\d$/.test(mid.tip ?? "") && l.t > 1 && l.t < 3 && l.paused, `${tag}: scrubbing goes there and doesn't swipe to the next tile`, { mid, t: l.t, page: await page(), at });
  // A phone takes its time for each jump: the bar stays where the finger left it, and doesn't go back to the places on the way.
  await p.eval(`(() => { const v = document.querySelector('${V} video'); let at = v.currentTime, busy = false;
    Object.defineProperties(v, { seeking: { configurable: true, get: () => busy }, currentTime: { configurable: true, get: () => at, set: (t) => {
      at = t; busy = true; setTimeout(() => { busy = false; v.dispatchEvent(new Event('timeupdate')); v.dispatchEvent(new Event('seeked')); }, 600); } } }); })()`);
  await drag(p, l.scrub.x + l.scrub.w * 0.2, y, l.scrub.x + l.scrub.w * 0.8);
  await finger(p, "touchEnd");
  const says = [];
  for (let k = 0; k < 18; k++) { says.push(await p.eval(`+document.querySelector('${V} .scrub').getAttribute('aria-valuenow')`)); await sleep(80); }
  const stands = await p.eval(`(() => { const v = document.querySelector('${V} video'), t = v.currentTime; delete v.seeking; delete v.currentTime; return t; })()`);
  check(says.every((n) => n === says[0]) && Math.abs(stands - says[0]) < 1 && stands > 5, `${tag}: let go, the bar stays there while the video still jumps`, { says: says.join(" "), stands });
  // Two taps at a side: 10 seconds, from any place.
  await p.eval(`document.querySelector('${V} video').currentTime = 2`); await sleep(200);
  await doubleTap(p, l.frame.x + l.frame.w * 0.85, l.frame.y + 30);
  const said = await p.eval(`document.querySelector('${V} .vp-jump')?.textContent`);
  await sleep(300);
  l = await look(p);
  check(l.t > 7.5 && said === "+10 s", `${tag}: two taps on the right go 10 seconds on`, { t: l.t, said });
  await sleep(500);
  await doubleTap(p, l.frame.x + l.frame.w * 0.15, l.frame.y + 30);
  await sleep(300);
  l = await look(p);
  check(l.t < 0.3, `${tag}: …and on the left 10 back`, l.t);
  await p.shot(`${SHOTS}/video-controls-${tag}.png`);
  // A swipe over the picture itself still turns the page.
  await sleep(400);
  await drag(p, 80, l.frame.y + 30, 330);
  await finger(p, "touchEnd");
  await sleep(700);
  check((await page()) === at - 1, `${tag}: a swipe over the picture still goes to the next tile`, { page: await page(), at });
  await drag(p, 330, l.frame.y + 30, 80); await finger(p, "touchEnd"); await sleep(700);
  // Full screen, and Back.
  const depth = await p.eval(`history.length`);
  await press(p, '[aria-label="Full screen"]');
  l = await until(async () => { const x = await look(p); return x.full ? x : null; }, 3000);
  await sleep(300);
  check(l?.fs, `${tag}: full screen`, l);
  await p.eval(`history.back()`);
  l = await until(async () => { const x = await look(p); return !x.full && !x.fs ? x : null; }, 3000);
  check(!!l && (await page()) === at && !!(await p.eval(`!!document.querySelector('${PANE}')`)), `${tag}: Back leaves full screen, not the chat`, { l, depth });
  await p.eval(`document.querySelector('${V} .shared-media-more') ? 0 : 0`);
}

/** Which of the full screen's buttons and controls lie across the picture's edge, half on it and half beside it. */
const across = (p) => p.eval(`(() => {
  const v = document.querySelector('.vp.full'); if (!v) return null;
  const r = (e) => { const b = e.getBoundingClientRect(); return [b.left, b.top, b.right, b.bottom].map(Math.round); }, pic = r(v.querySelector('video'));
  const out = (b) => b[2] <= pic[0] + 1 || b[0] >= pic[2] - 1 || b[3] <= pic[1] + 1 || b[1] >= pic[3] - 1, inside = (b) => b[0] >= pic[0] - 1 && b[1] >= pic[1] - 1 && b[2] <= pic[2] + 1 && b[3] <= pic[3] + 1;
  return { where: v.dataset.buttons, pic, screen: [innerWidth, innerHeight], parts: [...v.querySelectorAll('.lb-bar > button, .vp-bar, .vp-bar > *')].filter((e) => e.getClientRects().length && !out(r(e)) && !inside(r(e))).map((e) => [e.className, r(e)]) };
})()`);
/**
 * Full screen as the very first thing after the app was opened: Back leads to the chat, never out of the app. The video is
 * in view then, also on a phone that was turned meanwhile, and it doesn't go on playing where nobody sees it.
 */
async function andBack() {
  const p = await device(), tag = "phone, just opened";
  await p.viewport(412, 915, true, 2.625);
  await signIn(p, "Video back");
  await p.waitFor(`__mod('lib/store.ts').then(m => !!m.state.server)`);
  const words = (n) => "The upper bed was still dry in the morning. ".repeat(n);
  await open(p, await mock("/__mock/draw-chat", { title: "Beds", turns: [{ q: "How were the beds?", answer: words(30) }, { q: "Send me the video.", steps: [{ share: { ...RIDGE, ...TOLD } }], answer: words(60) }] }));
  const here = () => p.eval(`!!document.querySelector('${PANE} .shared-media')`).catch(() => false);
  /** How much of the video is in view, and whether it plays. */
  const now = () => p.eval(`(() => { const f = document.querySelector('${V} .media-frame').getBoundingClientRect(), t = document.querySelector('${PANE}').getBoundingClientRect(); return { top: Math.round(f.top), height: Math.round(f.height), view: Math.round(t.height), seen: Math.round(100 * Math.max(0, Math.min(f.bottom, t.bottom) - Math.max(f.top, t.top)) / Math.min(f.height, t.height)), plays: !document.querySelector('${V} video').paused }; })()`);
  const fill = async () => {
    const b = await p.eval(`(() => { const b = document.querySelector('${V} [aria-label="Full screen"]').getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
    await p.tap(b.x, b.y);
    return until(async () => (await look(p)).full, 3000);
  };
  const back = async () => { await p.eval(`history.back()`).catch(() => {}); await until(async () => (await here()) && !(await look(p)).full, 3000).catch(() => {}); await sleep(500); };
  await p.reload(500);
  await p.waitFor(`document.querySelector('${V} .media-frame')`, 15000);
  await p.eval(`document.querySelector('${PANE}').dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true })); 0`);
  await center(p);
  const l = await ready(p);
  await p.eval(`document.querySelector('${V} video').loop = true`);
  await p.tap(l.big.cx, l.big.cy);
  await until(async () => (await look(p)).t > 0.2);
  const was = await now();
  check(!!(await fill()), `${tag}: a video fills the screen`);
  const upright = await across(p);
  await p.shot(`${SHOTS}/video-full-phone.png`);
  await back();
  check(await here(), `${tag}: Back from a video that fills the screen leads to the chat, not out of the app`, await p.eval("location.href").catch((e) => String(e)));
  if (!(await here())) return p.close();
  const then = await now();
  check(Math.abs(then.top - was.top) < 2 && then.plays, `${tag}: …the video is where it was, and plays on`, { was, then });
  // Turned while it fills the screen: its place in the upright chat is out of view now.
  await fill();
  await p.viewport(915, 412, true, 2.625);
  await sleep(400);
  const sideways = await across(p);
  await p.tap(457, 60);
  await sleep(200);
  await p.shot(`${SHOTS}/video-full-phone-sideways.png`);
  await back();
  const turned = await now();
  // (Held sideways the video is as tall as the view: a little air above it, the rest of it under that.)
  check(turned.seen >= 90, `${tag}: turned meanwhile, Back brings the video into view`, turned);
  await p.viewport(412, 915, true, 2.625);
  await sleep(700);
  const again = await now();
  check(again.seen >= 95, `${tag}: …and turned back it is still there`, again);
  check(upright.where === "above" && !upright.parts.length && sideways.where === "beside" && !sideways.parts.length, `${tag}: held either way, no button and no bar lies across the picture's edge`, { upright, sideways });
  // Scrolled away it waits.
  if (!(await now()).plays) await p.eval(`document.querySelector('${V} video').play()`);
  await p.eval(`document.querySelector('${PANE}').dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true })); document.querySelector('${PANE}').scrollTop = 1e6`);
  const quiet = await until(async () => { const n = await now(); return !n.seen && !n.plays ? n : null; }, 3000);
  check(!!quiet, `${tag}: out of sight a video doesn't play on`, await now());
  check(!p.errors.length, `${tag}: no page errors`, p.errors.slice(0, 5));
  await p.close();
}

/** A thumb on its way through the chat comes down on a recording's line: the chat goes with it, the recording stays where it is. */
async function passing(p, tag) {
  const turn = (q, answer, steps) => ({ q, steps, answer: answer.repeat(300) });
  await open(p, await mock("/__mock/draw-chat", { title: "Memo", turns: [turn("Read it to me.", "What comes before it. "), turn("And the memo?", "What comes after it. ", [{ share: { name: "memo.ogg", mime: "audio/ogg", data: sound() } }])] }));
  // (Not in the first moment, when the chat isn't yet at its end.)
  await p.waitFor(`(() => { const t = document.querySelector('${PANE}'); return t.scrollTop > 0 && t.scrollHeight - t.clientHeight - t.scrollTop < 2; })()`, 5000);
  await p.eval(`document.querySelector('${PANE}').dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true })); 0`);
  await center(p);
  await ready(p);
  await center(p);
  const now = () => p.eval(`(() => { const a = document.querySelector('${V} audio'); return { top: Math.round(document.querySelector('${PANE}').scrollTop), at: a.currentTime, part: a.currentTime / a.duration, says: document.querySelector('${V} .shared-audio-time').textContent }; })()`);
  const was = await now(), { scrub } = await look(p);
  // What the page hears of the finger, said when the check fails.
  const heard = await p.eval(`(() => { const all = window.__heard = [], t = document.querySelector('${PANE}'), e = document.elementFromPoint(${scrub.cx}, ${scrub.cy}); for (const k of ['pointerdown', 'pointercancel', 'pointerup', 'touchmove', 'scroll']) addEventListener(k, (e) => { if (all.length < 40) all.push(k + (k === 'touchmove' ? e.defaultPrevented ? '!' : '' : '')); }, { capture: true, passive: true }); return { on: e?.className, line: ${JSON.stringify(scrub)}, room: t.scrollHeight - t.clientHeight - t.scrollTop }; })()`);
  await finger(p, "touchStart", scrub.cx, scrub.cy);
  for (let k = 1; k <= 10; k++) { await finger(p, "touchMove", scrub.cx, scrub.cy - 16 * k); await sleep(16); }
  const during = await now();
  await finger(p, "touchEnd");
  await sleep(700);
  const then = await now();
  check(then.top - was.top > 60 && !was.at && !during.at && !then.at && /^0:00 /.test(then.says), `${tag}: a thumb that scrolls past a recording scrolls the chat and leaves the recording where it is`, { was, during, then, ...heard, heard: await p.eval('window.__heard.join(" ")') });
  await center(p);
  const there = (await look(p)).scrub;
  await p.tap(there.x + there.w * 0.75, there.cy);
  const tapped = await until(async () => { const t = await now(); return t.part > 0.65 && t.part < 0.85 ? t : null; }, 2500);
  check(!!tapped, `${tag}: …and a tap on its line goes there`, tapped ?? await now());
  await p.eval(`document.querySelector('${V} audio').currentTime += 0.2`);
  await sleep(500);
  const bubble = await p.eval(`document.querySelector('${V} .scrub-tip')?.textContent ?? null`);
  check(bubble === null, `${tag}: …and no time is left standing over it when the finger is gone`, { bubble });
}

async function shapes(p, tag) {
  // Two in one chat: one sounds at a time, and a tall one has room for its controls.
  await open(p, await share("Two", { ...RIDGE, ...TOLD }, { name: "trail.webm", mime: "video/webm", data: trail(), width: 180, height: 320, duration_ms: 5000, sound: "none" }, { name: "memo.ogg", mime: "audio/ogg", data: sound() }));
  await center(p, 1);
  await ready(p, 0); await ready(p, 1); await ready(p, 2);
  await p.eval(`document.querySelectorAll('${V} video, ${V} audio').forEach(v => { v.loop = true; })`);
  await press(p, ".vp-big", 0); await sleep(300);
  await press(p, ".vp-big", 1); await sleep(400);
  let a = await look(p, 0), b = await look(p, 1);
  check(a.paused && !b.paused, `${tag}: starting one pauses the other`, { a: a.paused, b: b.paused });
  const fit = await p.eval(`(() => { const m = document.querySelectorAll('${V}')[1], f = m.querySelector('.vp').getBoundingClientRect(), parts = [...m.querySelectorAll('.vp-bar > *')].filter(e => e.getClientRects().length).map(e => { const r = e.getBoundingClientRect(); return [r.left - f.left, r.right - f.left]; }); return { w: f.width, parts, ok: parts.every(([x, y], i) => x >= -0.5 && y <= f.width + 0.5 && (!i || x >= parts[i - 1][1] - 0.5)) }; })()`);
  check(fit.w <= 181 && fit.ok && b.scrub.w >= 60, `${tag}: the controls fit a video 180 px wide`, { fit, scrub: b.scrub });
  // (On a phone every line ends where the column does, so that all buttons stand below each other.)
  const column = await p.eval(`document.querySelectorAll('${V}')[1].parentElement.clientWidth`);
  check((tag === "phone" ? Math.abs(b.line.w - column) <= 1 : b.line.w <= 272 + 1) && b.saveBox.x + b.saveBox.w <= b.line.x + b.line.w + 1, `${tag}: its block stays with it`, { line: b.line, column });
  await press(p, '.shared-audio-play', 2); await sleep(300);
  b = await look(p, 1); const c = await look(p, 2);
  check(b.paused && !c.paused && /^0:0\d · /.test(c.facts) && c.save === "ready" && c.scrub.w > 80 && c.name === "memo.ogg", `${tag}: a recording has the same bar and block`, { b: b.paused, c });
  // Without sound: a sign, no sentence. A wide one has room for it.
  await open(p, await share("Silent", { ...RIDGE, ...TOLD, sound: "none", name: "quiet.webm" }));
  await ready(p);
  await press(p, ".vp-big"); await sleep(400);
  a = await look(p);
  check(a.silent && !/sound/i.test(a.facts), `${tag}: a video without sound shows the crossed speaker`, a);
  // The picture has the same block. (Nothing more can be done with it in a browser, so there is no menu.)
  await open(p, await share("Picture", { name: "map.png", mime: "image/png", data: landscape(), width: 1280, height: 800 }));
  await p.waitFor(`document.querySelector('${V} img')?.complete`, 8000);
  a = await look(p);
  check(/^1280 × 800 · \d+ KB$/.test(a.facts) && a.save === "ready" && !a.more, `${tag}: a picture has the same block`, a);
  // One this device can't play, though its bytes are here.
  await open(p, await share("Odd", { name: "odd.mkv.mp4", mime: "video/mp4", data: "AAAA", size: 3000 }));
  const card = await until(() => p.eval(`document.querySelector('${PANE} .shared-file')?.innerText`));
  check(/odd\.mkv\.mp4/.test(card) && /Can.t play here · /.test(card) && await p.eval(`!!document.querySelector('${PANE} .shared-file .shared-file-get')`), `${tag}: a video this device can't play keeps its card with Download, and says so`, card);
}

/** The apps: their commands, stubbed. The phone's and the Linux computer's. */
const shell = (ua) => `(() => {
  Object.defineProperty(navigator, 'userAgent', { get: () => ${JSON.stringify(ua)} });
  const cbs = {}, listeners = {}; let n = 0, ws = null, rid = 0; const pending = new Map();
  window.__calls = [];
  window.__emit = (event, payload) => (listeners[event] ?? []).forEach(id => cbs[id]?.({ event, id: 0, payload }));
  const status = (state) => window.__emit('tessera://status', { state, serverId: 'srv_mock', endpoint: location.origin, error: null });
  async function connect() {
    status('connecting');
    const r = await (await fetch(location.origin + '/api/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: '123456', device_name: 'App' }) })).json();
    ws = new WebSocket(location.origin.replace(/^http/, 'ws') + '/api/ws?token=' + encodeURIComponent(r.token));
    ws.onopen = () => status('connected'); ws.onclose = () => status('disconnected');
    ws.onmessage = (m) => { const msg = JSON.parse(m.data); if (msg.event) window.__emit('tessera://event', msg.event); else if (pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); msg.error ? p.reject(msg.error) : p.resolve(msg.result ?? null); } };
  }
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } },
    transformCallback(cb) { const id = ++n; cbs[id] = cb; return id; },
    async invoke(cmd, args = {}) {
      if (!cmd.startsWith('plugin:event')) window.__calls.push({ cmd, args: cmd === 'rpc' ? args.request : args });
      switch (cmd) {
        case 'plugin:event|listen': (listeners[args.event] ||= []).push(args.handler); return args.handler;
        case 'servers_get': return { servers: [{ id: 'srv_mock', name: 'Mock server', endpoints: [location.origin], headers: {}, token: '', serverKey: '', fingerprint: '1111 2222', deviceName: 'App' }], active: 'srv_mock' };
        case 'server_connect': if (!ws) connect(); else status('connected'); return null;
        case 'rpc': return new Promise((resolve, reject) => { const id = ++rid; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method: args.request.method, params: args.request.params })); });
        case 'media_open': return window.__address?.(args) ?? null;
        case 'file_download': return new Promise((done, fail) => { window.__done = done; window.__fail = fail; });
        case 'file_saves': return window.__saves ?? [];
        case 'media_rest': return null;
        case 'plugin:window|is_fullscreen': return !!window.__full;
        case 'plugin:window|set_fullscreen': return null;
        case 'file_download_stop': window.__fail?.('cancelled'); return null;
        case 'file_save': return { name: args.name, location: '/home/me/Downloads/' + args.name, place: 'Downloads' };
        case 'plugin:event|unlisten': case 'servers_save': case 'server_disconnect': case 'app_resumed': case 'notifications_get': case 'file_open': case 'file_open_with': return null;
        default: throw 'command ' + cmd + ' not found';
      }
    },
  };
})()`;
const PHONE = "Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 Chrome/143.0 Mobile Safari/537.36";
const WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0 Safari/537.36 Edg/143.0";
const LINUX = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";

async function inTheApp(tag, ua, w, h, touch, dpr) {
  const p = await device();
  await p.viewport(w, h, touch, dpr);
  await p.send("Emulation.setUserAgentOverride", { userAgent: ua });
  await p.send("Page.addScriptToEvaluateOnNewDocument", { source: shell(ua) });
  await p.goto(APP, 1500);
  await p.waitFor(`__mod('lib/store.ts').then(m => m.state.conn.state === 'connected' && !!m.state.server)`, 15000);
  const calls = (cmd) => p.eval(`window.__calls.filter(c => c.cmd === ${JSON.stringify(cmd)}).map(c => c.args)`);
  // It plays from this device's own address: the page fetches nothing itself.
  await p.eval(`window.__address = () => 'data:video/webm;base64,${ridge()}'`);
  let s = await share("App", { ...RIDGE, ...TOLD, name: "stream.webm", size: 90 * PIECE });
  let id = Object.values(s.files)[0];
  await open(p, s);
  let l = await ready(p);
  // The chat that was open when the app started may show a video too.
  const opened = (await calls("media_open")).find((c) => c.id === id);
  check(l?.src === "data:" && opened?.mime === "video/webm" && opened.size === 90 * PIECE && !opened.whole && (await asked(id)).offsets.length === 0, `${tag}: a big video shows its first picture at once, played from the app's own address`, { opened, asked: await asked(id), l });
  await center(p);
  await press(p, ".vp-big");
  check(await until(async () => (await calls("media_open")).some((c) => c.id === id && c.whole)), `${tag}: once it plays the rest is fetched too`);
  await p.eval(`document.querySelector('${V} video').pause()`);
  await sleep(150);
  const rests = async (id) => (await calls("media_rest")).filter((c) => c.id === id).length;
  const paused = await rests(id);
  // On a connection that costs money a paused one stops arriving.
  await p.eval(`Object.defineProperty(navigator.connection, 'saveData', { configurable: true, get: () => !!window.__costly }); window.__costly = true; navigator.connection.dispatchEvent(new Event('change')); document.querySelector('${V} video').play(); 0`);
  await sleep(250);
  const before = await rests(id);
  await p.eval(`document.querySelector('${V} video').pause()`);
  const less = await until(async () => (await rests(id)) > before, 2000);
  await p.eval(`window.__costly = false; navigator.connection.dispatchEvent(new Event('change')); 0`);
  check(paused === 0 && less, `${tag}: paused, the rest still comes, but not when that costs money`, { paused, before, less });
  await ready(p);
  await press(p, ".media-save");
  await until(async () => (await calls("file_download")).length);
  const [dl] = await calls("file_download");
  await p.eval(`window.__emit('tessera://download', { id: '${id}', received: ${12 << 20}, size: ${45 << 20} })`);
  l = await look(p);
  check(dl?.id === id && dl.size === 90 * PIECE && dl.ask === false && dl.private === false && l.save === "downloading" && /^12 of 45 MB/.test(l.facts), `${tag}: saving shows how far it is`, { dl, l });
  await p.eval(`window.__emit('tessera://download', { id: '${id}', received: ${12 << 20}, size: ${45 << 20}, waiting: true })`);
  check((await look(p)).facts === "Offline · 12 of 45 MB", `${tag}: …also without a connection`, (await look(p)).facts);
  await press(p, ".media-save");
  await sleep(200);
  check((await calls("file_download_stop"))[0]?.id === id && (await look(p)).save === "ready", `${tag}: a second tap stops the app's saving`);
  await press(p, ".media-save");
  await until(async () => (await calls("file_download")).length === 2);
  // All of it is here and goes into Downloads: too late to stop, and it says so.
  await p.eval(`window.__emit('tessera://download', { id: '${id}', received: ${45 << 20}, size: ${45 << 20} })`);
  l = await look(p);
  check(l.facts === "Finishing" && await p.eval(`document.querySelector('${V} .media-save').disabled`), `${tag}: at the end it says so, and there is nothing to stop any more`, l);
  await p.eval(`window.__done({ name: 'stream.webm', location: '/x/stream.webm', place: 'Downloads' })`);
  l = await until(async () => { const x = await look(p); return x.save === "saved" ? x : null; });
  const folder = await p.eval(`!!document.querySelector('${V} [aria-label="Show in folder"]')`);
  check(l?.facts === "Saved in Downloads" && (await p.eval(`document.querySelector('${V} .media-save').getAttribute('aria-label')`)) === "Open stream.webm" && folder === !touch && !(await p.eval(`!!document.querySelector('.toast')`)),
    `${tag}: then where it is, with Open${touch ? "" : " and Show in folder"}, and no toast over it`, { l, folder });
  await press(p, ".media-save");
  check(await until(async () => (await calls("file_open"))[0]?.location === "/x/stream.webm"), `${tag}: Open opens it`);
  await p.shot(`${SHOTS}/video-saved-${tag}.png`);
  // Its menu: the other ways to open it, no second Save; Linux can ask where.
  await press(p, ".shared-media-more");
  const items = await until(() => p.eval(`[...document.querySelectorAll('.menu-pop .menu-label')].map(e => e.textContent)`).then((x) => x.length && x));
  check(items.some((t) => /^Open with/.test(t)) && !items.some((t) => /^(Save( on| to|$)|Download)/.test(t)) && items.includes("Save as…") === !touch, `${tag}: the menu holds the rest`, items);
  await p.key("Escape", "Escape", 0, 27);
  // The address breaks: the page's own store takes over.
  await p.eval(`window.__address = () => 'data:video/webm;base64,AAAA'`);
  s = await share("Falls back", { ...RIDGE, ...TOLD, name: "fallback.webm", size: 2 * PIECE });
  id = Object.values(s.files)[0];
  await open(p, s);
  if (!touch) {
    // The Linux app's engine can be out of decoders for a while: no card for that, play tries again.
    await sleep(2500);
    l = await look(p);
    check(await p.eval(`!!document.querySelector('${V} .vp-big') && !document.querySelector('${V} video').getAttribute('src') && !document.querySelector('${PANE} .shared-file')`) && /^0:08 · 480 × 270 · /.test(l.facts) && (await asked(id)).offsets.length === 0,
      `${tag}: a video that fails before anybody pressed play keeps its frame, facts and play button`, l);
    await press(p, ".vp-big");
  }
  l = await ready(p);
  check(l?.src === "blob:" && (await asked(id)).offsets.length === 2, `${tag}: when that address fails the page plays it from its own store`, { l, asked: await asked(id) });
  // What the page has is handed over.
  await press(p, ".media-save");
  await until(async () => (await calls("file_save")).length);
  check((await calls("file_save"))[0]?.name === "fallback.webm" && (await asked(id)).offsets.length === 2 && (await calls("file_download")).length === 2, `${tag}: …and hands it over to be saved`, { asked: (await asked(id)).offsets.length });
  // A private chat's video never gets an address (that would be a file on this device).
  const n = (await calls("media_open")).length;
  s = await mock("/__mock/draw-chat", { title: "Private", private: true, turns: [{ q: "Send it.", steps: [{ share: { ...RIDGE, ...TOLD, name: "private.webm" } }], answer: "There you go." }] });
  await open(p, s);
  l = await ready(p);
  check(l?.src === "blob:" && (await calls("media_open")).length === n, `${tag}: a private chat's video stays in the page`, l);
  const secret = Object.values(s.files)[0];
  check(!(await p.eval(`(localStorage['tessera.mediaSizes'] ?? '').includes('${secret}')`)), `${tag}: …and nothing about it is written down`);
  if (!touch) {
    await press(p, ".shared-media-more");
    await until(() => p.eval(`!!document.querySelector('.menu-pop .menu-label')`));
    await p.eval(`[...document.querySelectorAll('.menu-pop .menu-label')].find(e => /^Open with/.test(e.textContent)).closest('button').click()`);
    const [o] = await until(async () => { const c = await calls("file_open_with"); return c.length && c; });
    check(o?.id === secret && o.private === true, `${tag}: …and the app is told that it is private when it opens it`, o);
  }
  // Colours this computer's graphics driver ends the page with: the app says no, and the page must not try it itself.
  if (!touch) {
    await p.eval(`window.__address = (a) => { if (a.deep) throw 'this computer can not show it'; return null; }; 0`);
    s = await share("Deep", { ...RIDGE, ...TOLD, name: "sunset-hdr.webm", deep_color: true });
    id = Object.values(s.files)[0];
    await open(p, s);
    const card = await until(() => p.eval(`document.querySelector('${PANE} .shared-file .shared-file-meta')?.textContent`));
    await sleep(500);
    check(/^Can't play here · /.test(card) && (await asked(id)).offsets.length === 0 && !(await p.eval(`!!document.querySelector('${PANE} video')`)) && await p.eval(`!!document.querySelector('${PANE} .shared-file [aria-label="Open sunset-hdr.webm"]')`), `${tag}: a video that would end the page keeps its card, with Open and Save`, { card, asked: await asked(id) });
  }
  // Sound this computer has no decoder for.
  if (!touch) {
    await p.eval(`HTMLMediaElement.prototype.canPlayType = () => ''; window.__address = () => 'data:video/webm;base64,${ridge()}'; 0`);
    await open(p, await share("Deaf", { ...RIDGE, ...TOLD, sound: "aac", name: "phone-clip.mp4" }));
    await ready(p);
    check(await facts(p, / · No sound on this computer$/), `${tag}: sound this computer can't play is said in the facts`, await look(p));
  }
  check(!p.errors.length, `${tag}: no page errors`, p.errors.slice(0, 5));
  await p.close();
}

/** Saves that began before this page was there: the app goes on with them, and the page says how they stand. */
async function rejoined(tag, ua, w, h, touch, dpr) {
  const p = await device();
  await p.viewport(w, h, touch, dpr);
  await p.send("Emulation.setUserAgentOverride", { userAgent: ua });
  await p.send("Page.addScriptToEvaluateOnNewDocument", { source: shell(ua) });
  const s = await share("Before", { ...RIDGE, ...TOLD, name: "going.webm", size: 90 * PIECE }, { ...RIDGE, ...TOLD, name: "gone.webm" });
  const [going, gone] = Object.values(s.files);
  const save = { mime: "video/webm", size: 90 * PIECE, received: 12 << 20, waiting: false };
  await p.send("Page.addScriptToEvaluateOnNewDocument", { source: `window.__saves = ${JSON.stringify([{ ...save, id: going, name: "going.webm" }, { ...save, id: gone, name: "gone.webm", saved: { name: "gone.webm", location: "/x/gone.webm", place: "Downloads" } }])}` });
  await p.goto(APP, 1500);
  await p.waitFor(`__mod('lib/store.ts').then(m => m.state.conn.state === 'connected' && !!m.state.server)`, 15000);
  await open(p, s);
  let l = await until(async () => { const x = await look(p); return x?.save === "downloading" ? x : null; });
  const joined = (await p.eval(`window.__calls.filter(c => c.cmd === 'file_download').map(c => c.args)`));
  check(/^12 of 45 MB/.test(l?.facts) && joined.length === 1 && joined[0].id === going, `${tag}: a save that began before the page was there is shown and followed`, { l, joined });
  l = await look(p, 1);
  check(l?.save === "saved" && l.facts === "Saved in Downloads", `${tag}: …and one that ended meanwhile says where it is`, l);
  await p.eval(`window.__done({ name: 'going.webm', location: '/x/going.webm', place: 'Downloads' })`);
  check(await until(async () => (await look(p)).save === "saved"), `${tag}: …and it ends like any other`, await look(p));
  check(!p.errors.length, `${tag}: no page errors`, p.errors.slice(0, 5));
  await p.close();
}

/** Windows: the web view fills its window only, so the window goes along, and comes back to what it was. */
async function onWindows(tag) {
  const p = await device();
  await p.viewport(1280, 800, false, 1);
  await p.send("Emulation.setUserAgentOverride", { userAgent: WINDOWS });
  await p.send("Page.addScriptToEvaluateOnNewDocument", { source: shell(WINDOWS) });
  await p.goto(APP, 1500);
  await p.waitFor(`__mod('lib/store.ts').then(m => m.state.conn.state === 'connected' && !!m.state.server)`, 15000);
  await p.eval(`window.__address = () => 'data:video/webm;base64,${ridge()}'`);
  await open(p, await share("Wide", { ...RIDGE, ...TOLD }));
  await ready(p);
  await press(p, ".vp-big");
  await until(async () => !(await look(p)).paused);
  const around = async () => {
    await p.eval(`window.__calls.length = 0`);
    for (const full of [true, false]) { await press(p, `[aria-label="${full ? "Full screen" : "Close"}"]`); await until(async () => !!(await look(p)).full === full, 3000); await sleep(250); }
    return p.eval(`window.__calls.filter(c => c.cmd === 'plugin:window|set_fullscreen').map(c => c.args.value)`);
  };
  const plain = await around();
  await p.eval(`window.__full = true`);
  const was = await around();
  check(JSON.stringify(plain) === "[true,false]" && was.length === 0, `${tag}: the window fills the screen with the video, and stays as it was when it did before`, { plain, was });
  await p.close();
}

/** Six in one chat: the ones out of sight give their player back. */
async function many(p, tag) {
  await open(p, await mock("/__mock/draw-chat", { title: "Many", turns: Array.from({ length: 6 }, (_, i) => ({ q: `Cut ${i}`, steps: [{ share: { ...RIDGE, ...TOLD, name: `cut-${i}.webm` } }], answer: "Here is the next cut. ".repeat(40) })) }));
  await ready(p, 5);
  await p.eval(`document.querySelector('${PANE}').focus()`);
  await p.key("Home", "Home", 0, 36);
  await ready(p, 0);
  await sleep(9000);
  const src = await p.eval(`[...document.querySelectorAll('${V} video')].map(v => !!v.getAttribute('src'))`);
  check(src[0] && !src[5], `${tag}: players far away are given back`, src);
}

run(async () => {
  for (const [tag, w, h, touch, dpr] of [["phone", 412, 915, true, 2.625], ["desktop", 1440, 900, false, 1]]) {
    await mock("/__mock/reset");
    const p = await device();
    await p.viewport(w, h, touch, dpr);
    await signIn(p, `Video ${tag}`);
    await p.waitFor(`__mod('lib/store.ts').then(m => !!m.state.server)`);
    // `passing` before `byFinger`: once a page was in full screen (any, also without the app) a finger scrolls nothing any more in this browser.
    for (const part of [before, arriving, saving, touch ? passing : byMouse, touch ? byFinger : byKeys, playsOn, shapes, ...(touch ? [] : [many])]) await part(p, tag, w).catch((e) => check(false, `${tag}: ${part.name} ran to its end`, String(e?.stack ?? e).slice(0, 300)));
    check(!p.errors.length, `${tag}: no page errors`, p.errors.slice(0, 5));
    await p.close();
  }
  await andBack().catch((e) => check(false, "phone, just opened: gone through to its end", String(e?.message ?? e)));
  await inTheApp("phone app", PHONE, 412, 915, true, 2.625);
  await inTheApp("Linux app", LINUX, 1280, 800, false, 1);
  await rejoined("phone app", PHONE, 412, 915, true, 2.625);
  await onWindows("Windows app");
  finish();
});
