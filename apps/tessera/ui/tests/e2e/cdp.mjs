// Small CDP client for headless Chromium: isolated browser contexts (separate
// storage per "device"), flattened sessions, screenshots, input.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import os from "node:os";
import path from "node:path";

// Screenshots, logs and the browser profile go to E2E_OUT (default: a folder
// in the system temp directory), never into the source tree.
export const SCRATCH = process.env.E2E_OUT ?? path.join(os.tmpdir(), "tessera-e2e");
export const SHOTS = path.join(SCRATCH, "shots");
export const BEFORE = path.join(SCRATCH, "shots/before");
export const APP = process.env.APP ?? "http://localhost:5191/";
/** For `viewport`: a narrow window on a tablet (its split screen). One tile at a time under a finger, as on a phone, but a tablet shares its tiles. */
export const SPLIT = { on: [822, 1316] };
export const MOCK = process.env.MOCK ?? "http://127.0.0.1:7891";
/** With Ctrl: a chat pressed so (`click`, `clickText`, `mouse`) gets a tile of its own, however narrow the tiles become. By code that is `{ beside: true }`. */
export const BESIDE = 2;
const PORT = Number(process.env.CDP_PORT ?? 9347);
const profile = path.join(SCRATCH, "chrome");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export { sleep };

const pidFile = process.env.E2E_BROWSER_PID_FILE;
const endpoint = `ws://127.0.0.1:${PORT}/devtools/browser/`;
const startTime = pid => process.platform === "linux" ? fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").pop().split(" ")[19] : null;

async function ensureBrowser() {
  // A later suite may use only the exact browser announced to this runner, never
  // whatever answers /json/version (even if the port changed hands during startup).
  if (pidFile) {
    try {
      const { pid, start, webSocketDebuggerUrl } = JSON.parse(fs.readFileSync(pidFile, "utf8"));
      if (webSocketDebuggerUrl?.startsWith(endpoint) && startTime(pid) === start) {
        process.kill(pid, 0);
        return webSocketDebuggerUrl;
      }
    } catch {} // No browser yet, or a stale pid file.
  }
  await new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", e => reject(e.code === "EADDRINUSE"
      ? new Error(`CDP port ${PORT} already in use. Refusing to use a browser this run did not start.`) : e));
    probe.listen(PORT, "127.0.0.1", () => probe.close(resolve));
  });
  const p = spawn(
    // CHROMIUM: another build (for example, Chrome for Testing instead of system Chromium).
    process.env.CHROMIUM || "/usr/bin/chromium",
    [
      "--headless=new",
      `--remote-debugging-port=${PORT}`,
      `--user-data-dir=${profile}`,
      "--no-first-run",
      // Scrollbar-drag tests need native controls, not just Emulation.setScrollbarsHidden(false).
      ...(process.env.E2E_SCROLLBARS === '1' ? [] : ['--hide-scrollbars']),
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
      // Software compositing. GPU compositing through SwiftShader (E2E_GPU=swiftshader) costs four to
      // five times the CPU on a machine without a GPU, and its frames fall so far behind that
      // transitions and animations are still running long after the time they take (composer, drag).
      // Compositing stays in software; WebGL still works (the 3D model page, `model3d`).
      ...(process.env.E2E_GPU === "swiftshader" ? ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"] : ["--disable-gpu", "--enable-unsafe-swiftshader"]),
      "--window-size=1440,900",
      // Headless has no pointing device (hover: none): be a desktop with a mouse; touch emulation makes phones.
      "--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2",
      "about:blank",
    ],
    { detached: true, stdio: ["ignore", "ignore", "pipe"] },
  );
  const lines = createInterface({ input: p.stderr, signal: AbortSignal.timeout(12000) });
  p.once("error", e => lines.emit("error", e));
  p.unref();
  const owner = p.pid && { pid: p.pid, start: startTime(p.pid) };
  // Leave the PID for cleanup even if startup times out.
  if (pidFile && owner) fs.writeFileSync(pidFile, JSON.stringify(owner));
  try {
    for await (const line of lines) {
      const url = line.match(/^DevTools listening on (\S+)/)?.[1];
      if (!url?.startsWith(endpoint)) continue;
      if (pidFile) fs.writeFileSync(pidFile, JSON.stringify({ ...owner, webSocketDebuggerUrl: url }));
      return url;
    }
    throw new Error(`Chromium did not announce a browser on CDP port ${PORT}`);
  } finally {
    p.stderr.resume();
    p.stderr.unref();
  }
}

class Conn {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map(); // key: sessionId|method
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.method) {
        const k = `${m.sessionId ?? ""}|${m.method}`;
        for (const cb of this.listeners.get(k) ?? []) cb(m.params);
      }
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) reject(new Error(JSON.stringify(m.error)));
        else resolve(m.result);
      }
    };
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  on(sessionId, method, cb) {
    const k = `${sessionId ?? ""}|${method}`;
    if (!this.listeners.has(k)) this.listeners.set(k, new Set());
    this.listeners.get(k).add(cb);
    return () => this.listeners.get(k).delete(cb);
  }
}

/**
 * In the page as `__paints`: `look()` for every frame as it is painted, until it returns true. By then the page has
 * been laid out and has put itself right: its own layout observers came first, in as many rounds as they needed.
 * What requestAnimationFrame reads comes before all that, and nobody ever sees it.
 */
function paints(look) {
  // Deep inside: an observed element further out than the page's own would give those rounds they don't have without it.
  const box = document.createElement("div");
  box.style.cssText = "position:fixed;visibility:hidden;pointer-events:none";
  let at = document.body.appendChild(box);
  const probes = Array.from({ length: 60 }, () => {
    at = at.appendChild(document.createElement("div"));
    at.style.cssText = "width:1px;height:1px";
    return at;
  }).slice(-3);
  (function frame() {
    let round = 0;
    const ro = new ResizeObserver(() => {
      if (++round < probes.length) return ro.observe(probes[round]);
      ro.disconnect();
      if (look()) box.remove();
      else requestAnimationFrame(frame);
    });
    ro.observe(probes[0]);
  })();
}

export class Page {
  constructor(conn, sessionId, targetId) {
    this.conn = conn;
    this.sid = sessionId;
    this.targetId = targetId;
    this.errors = [];
    this.logs = [];
  }
  send(method, params = {}) {
    return this.conn.send(method, params, this.sid);
  }
  on(method, cb) {
    return this.conn.on(this.sid, method, cb);
  }
  async init() {
    await this.send("Page.enable");
    await this.send("Runtime.enable");
    // Import the app's own module instance (Vite may serve it with ?t= after edits).
    await this.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `window.__mod = (n) => { const want = '/src/' + n; const hit = performance.getEntriesByType('resource').map((e) => e.name).filter((u) => { try { return new URL(u).pathname === want; } catch { return false; } }).pop(); return import(hit ?? want); };`,
    });
    // …and its libraries: "solid-js", "solid-js_store", "dompurify". (On the built page both come from built.config.mjs.)
    await this.send("Page.addScriptToEvaluateOnNewDocument", {
      source: "window.__lib = (name) => import(performance.getEntriesByType('resource').map((e) => e.name).find((u) => new URL(u).pathname.endsWith('/' + name + '.js')));",
    });
    await this.send("Page.addScriptToEvaluateOnNewDocument", { source: `window.__paints = ${paints};` });
    // The browser lists 250 loaded files and forgets the rest. The app has more: what loads late would seem never to come.
    await this.send("Page.addScriptToEvaluateOnNewDocument", { source: "performance.setResourceTimingBufferSize(5000);" });
    this.on("Runtime.exceptionThrown", (e) => this.errors.push(e.exceptionDetails?.exception?.description?.slice(0, 400) ?? e.exceptionDetails?.text));
    this.on("Runtime.consoleAPICalled", (e) => {
      const text = e.args.map((a) => a.value ?? a.description ?? "").join(" ");
      this.logs.push(`[${e.type}] ${text}`);
      if (e.type === "error") this.errors.push("console.error: " + text.slice(0, 400));
    });
  }
  // Headless Chrome computes the backing size of out-of-process frames
  // using the display scale, but their CSS viewport using the override.
  // A 290px sandbox on a 1x display otherwise gets 110px at 2.625x.
  // Match the display before navigation. Keep isolation and touch emulation.
  async display(dpr) {
    if (this.displayScale === dpr) return;
    const { screenInfos } = await this.send('Emulation.getScreenInfos');
    let screen = screenInfos.find(s => s.devicePixelRatio === dpr);
    if (!screen) {
      const left = Math.max(...screenInfos.map(s => s.left + Math.ceil(s.width * s.devicePixelRatio)));
      ({ screenInfo: screen } = await this.send('Emulation.addScreen', {
        left, top: 0, width: 2560, height: 1600, devicePixelRatio: dpr,
      }));
    }
    const { windowId } = await this.conn.send('Browser.getWindowForTarget', { targetId: this.targetId });
    await this.conn.send('Browser.setWindowBounds', {
      windowId, bounds: { left: screen.left + 4, top: screen.top + 4, width: 760, height: 560 },
    });
    this.displayScale = dpr;
  }
  // `screen: false` keeps the default display: for touch suites without isolated frames, where the added
  // screen makes headless Chrome hand a swipe over a scrollable block to the page (tiles-touch).
  /** `on`: the size of the screen it is a window of; without it the window is the whole screen. */
  async viewport(width, height, mobile = false, dpr = 1, { screen = true, on } = {}) {
    if (screen && (dpr > 1 || this.displayScale)) await this.display(dpr);
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dpr, mobile, ...(on && { screenWidth: on[0], screenHeight: on[1] }) });
    await this.send("Emulation.setTouchEmulationEnabled", mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
    await this.send("Emulation.setUserAgentOverride", {
      userAgent: mobile
        ? "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36"
        : "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36",
    });
  }
  async theme(t) {
    // Through the app's own prefs when it's running (so everything follows), else storage.
    await this.eval(`(async () => { try { if (window.__mod && document.querySelector('.app')) { (await __mod('lib/prefs.ts')).setPrefs('theme', ${JSON.stringify(t)}); await new Promise((r) => setTimeout(r, 60)); return; } } catch {} const p = JSON.parse(localStorage.getItem('tessera.prefs') || '{}'); p.theme = ${JSON.stringify(t)}; localStorage.setItem('tessera.prefs', JSON.stringify(p)); document.documentElement.dataset.theme = ${JSON.stringify(t)}; })()`);
  }
  async goto(url, wait = 1200) {
    await this.send("Page.navigate", { url });
    await sleep(wait);
  }
  async reload(wait = 1200) {
    await this.send("Page.reload", {});
    await sleep(wait);
  }
  async eval(expr) {
    const r = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error("eval: " + JSON.stringify(r.exceptionDetails).slice(0, 600));
    return r.result.value;
  }
  wait(ms) {
    return sleep(ms);
  }
  async waitFor(expr, timeout = 8000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      try {
        if (await this.eval(`(async () => !!(await (${expr})))()`)) return true;
      } catch {}
      await sleep(80);
    }
    throw new Error("waitFor timeout: " + expr);
  }
  async box(selector) {
    return this.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.scrollIntoView({block:'nearest'}); const r = el.getBoundingClientRect(); return {x:r.x,y:r.y,w:r.width,h:r.height,cx:r.x + r.width/2, cy:r.y + r.height/2}; })()`);
  }
  /** Somebody goes to a card that waits and reads it before they press on it (src/lib/cardPress.ts; what comes too early: card-press). */
  async read(selector, text = "") {
    if (await this.eval(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e => e.textContent.includes(${JSON.stringify(text)}) && e.getClientRects().length); if (!e?.closest('.approval, .ask')) return false; e.scrollIntoView({block:'nearest'}); return true; })()`)) await sleep(600);
  }
  async click(selector, mods = 0) {
    await this.read(selector);
    const b = await this.box(selector);
    if (!b) throw new Error("no element " + selector);
    await this.mouse(b.cx, b.cy, mods);
  }
  async clickText(sel, text, mods = 0) {
    await this.read(sel, text);
    const b = await this.eval(`(() => { const els = [...document.querySelectorAll(${JSON.stringify(sel)})].filter(e => e.textContent.includes(${JSON.stringify(text)}) && e.getClientRects().length); const e = els[0]; if (!e) return null; e.scrollIntoView({block:'nearest'}); const r = e.getBoundingClientRect(); return [r.x + r.width/2, r.y + r.height/2]; })()`);
    if (!b) throw new Error(`no ${sel} with ${text}`);
    await this.mouse(b[0], b[1], mods);
  }
  /** Until the half second is over in which the spot of a sheet, a dialog or a menu that went takes no press (src/lib/twice.ts). */
  async rested() {
    await this.waitFor("__mod('components/primitives.tsx').then((m) => performance.now() - m.wentAt > 500)");
  }
  async mouse(x, y, mods = 0) {
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1, modifiers: mods });
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1, modifiers: mods });
    await sleep(120);
  }
  async down(x, y) {
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  }
  async move(x, y) {
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 });
  }
  async up(x, y) {
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  }
  async tap(x, y) {
    await this.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await sleep(40);
    await this.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await sleep(150);
  }
  /** A finger that stays down (a phone's pencil has the New menu then). */
  async hold(x, y) {
    await this.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await sleep(600);
    await this.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await sleep(150);
  }
  async type(text) {
    await this.send("Input.insertText", { text });
    await sleep(40);
  }
  async key(key, code = key, mods = 0, keyCode = 0) {
    const text = key === "Enter" ? "\r" : key.length === 1 ? key : undefined;
    await this.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, modifiers: mods, windowsVirtualKeyCode: keyCode, text });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, modifiers: mods, windowsVirtualKeyCode: keyCode });
    await sleep(60);
  }
  async shot(file, clip) {
    const r = await this.send("Page.captureScreenshot", { format: "png", ...(clip ? { clip: { ...clip, scale: 1 } } : {}) });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(r.data, "base64"));
    console.log("saved", path.relative(SCRATCH, file));
  }
  async close() {
    await this.conn.send("Target.closeTarget", { targetId: this.targetId }).catch(() => {});
  }
}

let conn = null;
export async function browser() {
  if (conn) return conn;
  const ws = new WebSocket(await ensureBrowser());
  await new Promise((r, j) => {
    ws.onopen = r;
    ws.onerror = j;
  });
  conn = new Conn(ws);
  return conn;
}

/** A fresh isolated "device" (own cookies/localStorage) with one page. */
export async function device(url = "about:blank") {
  const c = await browser();
  const { browserContextId } = await c.send("Target.createBrowserContext", { disposeOnDetach: true });
  const { targetId } = await c.send("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = await c.send("Target.attachToTarget", { targetId, flatten: true });
  const p = new Page(c, sessionId, targetId);
  p.contextId = browserContextId;
  await p.init();
  if (url !== "about:blank") await p.goto(url);
  return p;
}

export async function mock(pathname, body) {
  const r = await fetch(MOCK + pathname, { method: "POST", headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return r.json();
}

/**
 * A one-time pairing code: the mock's fixed one, or (a real throwaway server, REAL_TOKEN = a token
 * file such as its cli-token) a fresh code from `create_pairing` (only the newest code is valid).
 */
async function pairingCode() {
  if (!process.env.REAL_TOKEN) return "123456";
  const token = fs.readFileSync(process.env.REAL_TOKEN, "utf8").trim();
  const ws = new WebSocket(MOCK.replace("http", "ws") + `/api/ws?token=${encodeURIComponent(token)}`);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = () => rej(new Error("can't reach the server for a pairing code"));
  });
  const ask = (id, method, params) =>
    new Promise((res) => {
      ws.onmessage = (m) => {
        const msg = JSON.parse(m.data);
        if (msg.id === id) res(msg);
      };
      ws.send(JSON.stringify({ id, method, ...(params ? { params } : {}) }));
    });
  await ask(1, "hello", { client: "test", version: "0" });
  const r = await ask(2, "create_pairing");
  ws.close();
  return r.result.code;
}
/**
 * In an open menu (the New menu), pick the row `label` (never a terminal that was put away); a row under "More" opens
 * More first.
 * `touch`: tap it (phones) instead of clicking.
 */
export async function menuPick(p, label, touch = false) {
  await p.waitFor(`document.querySelector('.menu-pop .menu-item')`, 3000).catch(() => {});
  const row = (l) => p.eval(`(() => { const e = [...document.querySelectorAll('.menu-pop .menu-item:not([data-terminal])')].find((x) => x.querySelector('.menu-label')?.textContent === ${JSON.stringify(l)}); if (!e) return null; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { cx: r.x + r.width / 2, cy: r.y + r.height / 2 }; })()`);
  const hit = (b) => (touch ? p.tap(b.cx, b.cy) : p.mouse(b.cx, b.cy));
  let b = await row(label);
  if (!b) {
    const more = await row("More");
    if (more) {
      await hit(more);
      await sleep(250);
      b = await row(label);
    }
  }
  if (!b) throw new Error(`no menu row ${label} in: ${await p.eval(`[...document.querySelectorAll('.menu-pop .menu-label')].map((l) => l.textContent).join()`)}`);
  await hit(b);
}

/** From the open menu of a chat to one of the pages behind it: "permission", "room" or "settings". */
export async function optionsPage(p, page) {
  await p.waitFor(`document.querySelector('.tile-opts [data-page="${page}"]')`, 8000);
  await p.click(`.tile-opts [data-page="${page}"]`);
  await p.waitFor(`document.querySelector('.tile-opts .opt-back')`);
}

/** The New menu's rows as shown (labels), More still folded. */
export const menuLabels = (p) => p.eval(`[...document.querySelectorAll('.menu-pop .menu-item .menu-label')].map((e) => e.textContent)`);

// ── The long forms (a scheduled task, a bot): a field and a choice are found by the name a person reads ──
const inForm = (selector, label) => `[...document.querySelectorAll('.form-modal ${selector}')].find((e) => e.getClientRects().length && ((l) => l === ${JSON.stringify(label)} || l?.startsWith(${JSON.stringify(label)} + ':'))(e.getAttribute('aria-label')))`;
/** The names of the fields in view, from top to bottom. */
export const formFields = (p) => p.eval(`[...document.querySelectorAll('.form-modal .field-label')].filter((e) => e.getClientRects().length).map((e) => e.textContent.trim())`);
/** What the choice `label` says now (null: there is none). */
export const chosen = (p, label) => p.eval(`(${inForm("button.pick", label)})?.querySelector('.pick-text').textContent.trim() ?? null`);
/** What stands in the text field `label` (null: there is none). */
export const written = (p, label) => p.eval(`(${inForm(":is(input, textarea)", label)})?.value ?? null`);
/** Writes over what stands in the text field `label`. */
export const fillForm = (p, label, value) => p.eval(`(() => {
  const e = ${inForm(":is(input, textarea)", label)};
  if (!e) throw Error('no field ' + ${JSON.stringify(label)});
  e.focus();
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value').set.call(e, ${JSON.stringify(value)});
  e.dispatchEvent(new Event('input', { bubbles: true }));
})()`);
/** Opens the choice `label`; its rows are the app's own menu. */
export async function openChoice(p, label) {
  const at = await p.eval(`(() => { const b = ${inForm("button.pick", label)}; if (!b) return null; b.scrollIntoView({ block: 'center', behavior: 'instant' }); const r = b.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  if (!at) throw new Error(`no choice ${label}`);
  await p.mouse(...at);
  await p.waitFor(`document.querySelector('.menu-pop .menu-item') && document.querySelector('.menu-pop').getAnimations({ subtree: true }).every((a) => a.playState !== 'running')`, 4000);
}
/** Opens the choice `label` and presses the rows `path`, one after the other ("Every few hours", "Every 6 hours"). */
export async function choose(p, label, ...path) {
  await openChoice(p, label);
  for (const text of path) {
    const row = `[...document.querySelectorAll('.menu-pop .menu-item')].find((e) => e.querySelector('.menu-label')?.textContent === ${JSON.stringify(text)})`;
    await p.waitFor(row, 4000);
    await p.mouse(...(await p.eval(`(() => { const e = ${row}; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`)));
  }
  await p.waitFor(`!document.querySelector('.menu-pop')`, 4000);
}
/** Opens the form's model menu, looks for the model called `name` and takes it. */
export async function chooseModel(p, name) {
  await p.eval(`(() => { const b = [...document.querySelectorAll('.form-modal .model-pick')].find((e) => e.getClientRects().length); b.scrollIntoView({ block: 'center', behavior: 'instant' }); b.click(); })()`);
  await p.waitFor(`document.querySelector('.pop-model input[aria-label="Search models"]')`, 6000);
  await p.eval(`(() => { const e = document.querySelector('.pop-model input[aria-label="Search models"]'); e.focus(); e.value = ${JSON.stringify(name)}; e.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  const row = `[...document.querySelectorAll('.pop-model .model-group .model-item')].find((e) => e.querySelector('.menu-label').textContent === ${JSON.stringify(name)})`;
  await p.waitFor(row, 4000);
  await p.eval(`(${row}).click()`);
  await p.waitFor(`!document.querySelector('.pop-model')`, 4000);
}
/** Opens the line that holds what few need, if it is folded. */
export async function openMore(p) {
  const line = `[...document.querySelectorAll('.form-modal .form-more > .form-more-line')].find((e) => e.getClientRects().length)`;
  await p.waitFor(line, 8000);
  await p.eval(`(() => { const e = ${line}; if (e.getAttribute('aria-expanded') === 'false') e.click(); })()`);
  await p.waitFor(`document.querySelector('.form-modal .form-more-body:not([hidden]) .field')`, 4000);
}

/** Pick a section through the visible sidebar controls, tapping in an open drawer. */
export async function sidebarPick(p, id, drawer = false) {
  const side = drawer ? ".drawer-layer.open .sidebar" : ".sidebar:not(.drawer)";
  const hit = async (selector) => {
    if (!drawer) return p.click(selector);
    const b = await p.box(selector);
    if (!b) throw new Error(`no drawer control ${selector}`);
    await p.tap(b.cx, b.cy);
  };
  const item = `.sb-tab#sb-tab-${drawer ? "drawer" : "full"}-${id}`;
  if (id === "chats" || id === "bots") return hit(`${side} ${item}`);
  await hit(`${side} .sb-more`);
  const target = `${side} .sb-more-menu ${item}`;
  await p.waitFor(`document.querySelector('${target}')?.getClientRects().length`);
  await hit(target);
  await p.waitFor(`!document.querySelector('${side} .sb-more-menu')?.getClientRects().length`);
}

/** A zone where it is `hour` o'clock now, so that a check of times holds at any hour (`Emulation.setTimezoneOverride`). */
export const zoneAt = (hour) => { const n = (hour - new Date().getUTCHours() + 36) % 24 - 12; return `Etc/GMT${n > 0 ? "-" : "+"}${Math.abs(n)}`; };

/** Pair a page with the mock and load the app signed in. */
export async function signIn(p, name = "Test device") {
  await p.goto(APP, 600);
  const code = await pairingCode();
  await p.eval(`fetch('/api/pair',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code:${JSON.stringify(code)},device_name:${JSON.stringify(name)}})}).then(r=>r.json()).then(j=>localStorage.setItem('tessera.token', JSON.stringify(j.token)))`);
  await p.goto(APP, 1500);
  // A fresh throwaway checkout may still be optimizing Vite dependencies.
  // This is setup only; transcript/composer latency is measured separately.
  await p.waitFor(`document.querySelector('.workspace')`, 120000);
  // Then the app has settled: what comes before that is tests/e2e/first-second.mjs.
  await p.waitFor(`__mod('lib/dragState.ts').then((m) => m.tileParts.get())`, 5000).catch(() => {});
}

/** Scroll away from the live tail like a reader before placing an older row in view. */
export async function readEarlier(p, selector = ".pane.focused .transcript") {
  const r = await p.box(selector);
  if (!r) throw new Error("no transcript " + selector);
  await p.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: r.x + 8, y: r.cy, deltaX: 0, deltaY: -1000 });
  // A carousel or nested code scroller can consume the native wheel. Arm the
  // transcript itself before positioning the requested older row.
  await p.eval(`(() => { const t = document.querySelector(${JSON.stringify(selector)}); t.dispatchEvent(new WheelEvent('wheel', { deltaY: -1000, bubbles: true })); t.scrollTop = 0; })()`);
  await sleep(250);
}
/**
 * Open every folded finished turn in `scope`: its plan and checks, then everything it said and did, a row
 * each (without step groups: every step is on the page at once, and a tap on its row shows
 * its command and output). Waits until the rows are drawn. Returns how many turns it opened.
 */
export async function unfold(p, scope = ".pane.focused") {
  return p.eval(`(async () => {
    const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const heads = [...document.querySelectorAll(${JSON.stringify(`${scope} .turn-fold-head[aria-expanded="false"]`)})];
    const folds = [...new Set(heads.map((h) => h.closest('[data-fold]')?.dataset.fold).filter(Boolean))];
    for (const h of heads) h.click();
    await frames();
    // The first opening in a chat loads the turn's part, and draws its line anew: wait (up to 3 s) until each opened turn is drawn.
    const drawn = () => folds.every((k) => {
      const row = document.querySelector('[data-fold="' + CSS.escape(k) + '"]');
      return row?.querySelector('.turn-fold.open') && (row.nextElementSibling?.matches('.work-history, .work-earlier') || row.querySelector('.plan-list, .goal-details'));
    });
    for (const end = performance.now() + 3000; !drawn() && performance.now() < end;) await frames();
    return folds.length;
  })()`);
}
/**
 * Opens the running turn's live line (its work is folded into it while it runs: tests/e2e/live-fold.mjs),
 * once it shows; true when it was opened (or already open). Its plan, if it has one, opens by its own line.
 */
export async function openLive(p, scope = ".pane.focused", timeout = 15000) {
  const sel = `${scope} .item-fold:not([hidden]) .turn-fold.live .work-head`;
  const shown = await p.waitFor(`document.querySelector(${JSON.stringify(sel)})`, timeout).then(() => true, () => false);
  if (!shown) return false;
  return p.eval(`(async () => {
    const h = document.querySelector(${JSON.stringify(sel)});
    if (h.getAttribute('aria-expanded') !== 'true') h.click();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return true;
  })()`);
}
/** How the working sign at `sel` looked within `ms`, each look once: how lit its squares are. A single look: it held still. */
export const signLooks = (p, sel, ms = 900) => p.eval(`new Promise((done) => {
  const looks = new Set(), from = performance.now();
  const look = () => {
    const sign = document.querySelector(${JSON.stringify(sel)});
    if (sign) looks.add([...sign.children].map((i) => getComputedStyle(i).opacity).join());
    if (performance.now() - from < ${ms}) setTimeout(look, 40);
    else done([...looks].map((l) => l.split(',').map(Number)));
  };
  look();
})`);

let failures = 0;
/** The pages of one visual (in the chat, enlarged): what each of them says to `expression`. */
export async function inFrames(p, board, expression) {
  const said = [];
  for (const t of (await p.conn.send("Target.getTargets")).targetInfos.filter((t) => t.type === "iframe" && t.url.includes(board))) {
    const { sessionId } = await p.conn.send("Target.attachToTarget", { targetId: t.targetId, flatten: true });
    said.push((await p.conn.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)).result.value);
    await p.conn.send("Target.detachFromTarget", { sessionId });
  }
  return said;
}
export function check(cond, msg, extra) {
  if (cond) console.log("  ok  ", msg);
  else {
    failures++;
    console.log("  FAIL", msg, extra !== undefined ? JSON.stringify(extra).slice(0, 600) : "");
  }
  return cond;
}
export function finish() {
  console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL OK");
  process.exitCode = failures ? 1 : 0;
}

/** A plain WebSocket client for the mock (no UI). */
export async function wsClient(name = "script", more = "") {
  const pr = await fetch(MOCK + "/api/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: await pairingCode(), device_name: name }) });
  const { token } = await pr.json();
  if (!token) throw new Error("pairing failed");
  const ws = new WebSocket(MOCK.replace("http", "ws") + `/api/ws?token=${token}${more}`);
  const events = [];
  const pending = new Map();
  let id = 0;
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.event) events.push(msg.event);
    else if (pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  };
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
  const rpc = (method, params = {}) =>
    new Promise((resolve) => {
      const i = ++id;
      pending.set(i, resolve);
      // Unit requests take no params (the real server refuses `{}` for them).
      ws.send(JSON.stringify({ id: i, method, ...(Object.keys(params).length ? { params } : {}) }));
    });
  await rpc("hello", { client: "test", version: "0" });
  return { ws, rpc, events, close: () => ws.close() };
}

export async function run(fn) {
  try {
    await fn();
  } catch (e) {
    console.error("SCRIPT ERROR", e.stack ?? e.message);
    process.exitCode = 1;
  }
  process.exit(process.exitCode ?? 0);
}
