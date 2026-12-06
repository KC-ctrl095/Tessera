// Visuals drawn right in the chat (the agent's `whiteboard show` of HTML, notes or a picture): full width of
// the message column, drawn at once, as tall as their content, with one menu for Full screen, Save and other actions. Checked here:
//   · drawn in place, in a sandboxed frame (scripts only, no origin of its own) on the board page with the
//     app's colours, no tile popping up; light and dark; desktop, phone, cover screen and Fold open;
//   · updating the same id redraws it at the newest call; the earlier one becomes one line pointing to it;
//   · a visual that tries to get out can't: no request reaches a reachable address (other origin or the
//     page's own), no top navigation, no popup, no access to the app, storage or cookies, no keyboard grab,
//     and leaving for another page stops it; made-up sizes are capped, other frames' and the app's own
//     messages change nothing, a page chasing its own height is frozen;
//   · long chats: only visuals near the visible part have frames; history keeps them across a reload;
//   · older calls draw inline when their same-chat visual can be resolved.
import fs from "node:fs";
import path from "node:path";
import { MOCK, SCRATCH, SHOTS, check, device, finish, mock, readEarlier, run, signIn, sleep, wsClient } from "./cdp.mjs";

const OUT = path.join(SHOTS, "inline-visuals");
const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => { ${js} })`);
const boards = async () => (await (await fetch(`${MOCK}/__mock/boards`)).json());
const probes = async () => (await (await fetch(`${MOCK}/__mock/probes`)).json());
const waitFor = async (fn, ms = 8000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(100);
  }
  return null;
};
const idle = (probe, sid, ms = 20000) => waitFor(async () => (await probe.rpc("get_session", { session_id: sid })).result?.info?.status === "idle", ms);
const tilesOfKind = (p, type) => ws(p, `return Object.values(m.workspace.panes).filter(x => x.content.type === '${type}').length`);

/** Open a chat in the focused tile; its pane id. */
async function openChat(p, sid) {
  await ws(p, `m.openSession('${sid}', { pane: m.workspace.focused() })`);
  await sleep(700);
  return ws(p, `return m.workspace.order().find(id => m.workspace.panes[id].content.sessionId === '${sid}')`);
}
async function send(p, pane, text) {
  await ws(p, `m.focusComposer('${pane}')`);
  await p.type(text);
  await p.key("Enter", "Enter");
  await sleep(500);
}
/** What the page shows of the visuals in a pane: one entry per `.ivis`, in order. */
const visuals = (p, pane) =>
  p.eval(`(() => [...document.querySelectorAll('[data-pane-id="${pane}"] .ivis')].map((v) => {
    const f = v.querySelector('iframe.ivis-frame');
    const box = v.querySelector('.ivis-frame-box');
    const r = v.getBoundingClientRect();
    return { call: v.dataset.visualCall, board: v.dataset.board, title: v.querySelector('.ivis-title')?.textContent ?? '', w: r.width, top: r.top,
      frame: f ? { sandbox: f.getAttribute('sandbox'), src: f.src, allow: f.getAttribute('allow'), h: f.getBoundingClientRect().height } : null,
      ready: !!box?.classList.contains('ready'), boxH: box ? box.getBoundingClientRect().height : null,
      note: v.querySelector('.ivis-note')?.textContent ?? null, prose: !!v.querySelector('.ivis-prose'), img: !!v.querySelector('.ivis-image img') };
  }))()`);
const lastVisual = async (p, pane) => (await visuals(p, pane)).pop();
/** A CDP session inside the frame whose address contains `part`. */
async function frameSession(p, part) {
  const ft = await waitFor(async () => (await p.conn.send("Target.getTargets")).targetInfos.find((t) => t.type === "iframe" && t.url.includes(part)), 8000);
  if (!ft) return null;
  const { sessionId } = await p.conn.send("Target.attachToTarget", { targetId: ft.targetId, flatten: true });
  return {
    eval: async (expr) => (await p.conn.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, sessionId)).result.value,
    detach: () => p.conn.send("Target.detachFromTarget", { sessionId }).catch(() => {}),
  };
}
const paneShot = async (p, pane, name) => {
  const clip = await p.eval(`(() => { const r = document.querySelector('[data-pane-id="${pane}"]').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);
  await p.shot(path.join(OUT, `${name}.png`), clip);
};
const scrollTo = (p, sel) => p.eval(`document.querySelector(${JSON.stringify(sel)})?.scrollIntoView({ block: 'center' })`);
/**
 * A very tall visual ("A long list") in `pane` never takes the whole chat: at most 80% of its visible height
 * (the rest scrolls inside the frame), and with its top scrolled away its options button stays
 * in sight over it (batch 31 security review: a page must not pass for one of the app's screens).
 */
async function tallStaysAVisual(p, pane, label, { sticky = true } = {}) {
  const sel = (s) => `[data-pane-id="${pane}"] ${s}`;
  const find = `[...document.querySelectorAll('${sel(".ivis")}')].find((x) => x.querySelector('.ivis-title')?.textContent.startsWith('A long list'))`;
  const chat = await p.eval(`document.querySelector('${sel(".transcript")}').clientHeight`);
  const cap = Math.min(1600, Math.floor(chat * 0.8));
  const v = await waitFor(async () => { const v = (await visuals(p, pane)).find((x) => x.title.startsWith("A long list")); return v?.ready && v.boxH >= cap - 1 ? v : null; }, 10000);
  check(!!v && Math.abs(v.boxH - cap) <= 1, `${label}: a very tall visual takes at most 80% of the chat's height`, { box: v?.boxH, chat, cap });
  const fr = v ? await frameSession(p, v.board) : null;
  const inside = fr ? await fr.eval(`(() => { const top = document.scrollingElement; top.scrollTop = 400; return { scrolled: top.scrollTop, tall: top.scrollHeight > innerHeight + 100 }; })()`) : null;
  await fr?.detach();
  check(!!inside && inside.tall && inside.scrolled > 0, `${label}: …the rest scrolls inside it`, inside);
  if (!sticky) return;
  await readEarlier(p, sel(".transcript"));
  await p.eval(`(() => { const t = document.querySelector('${sel(".transcript")}'); const v = ${find}; t.scrollTop += v.getBoundingClientRect().top - t.getBoundingClientRect().top + 120; })()`);
  await sleep(400);
  const head = await p.eval(`(() => {
    const t = document.querySelector('${sel(".transcript")}').getBoundingClientRect();
    const v = ${find};
    const h = v.querySelector('.ivis-act'), r = h.getBoundingClientRect(), box = v.querySelector('.ivis-frame-box').getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { top: Math.round(r.top - t.top), inView: r.top >= t.top - 1 && r.bottom <= t.bottom + 1, onTop: !!hit && h.contains(hit), boxAbove: box.top < t.top, full: h.getAttribute('aria-label') === 'Visual options' };
  })()`);
  check(head.inView && head.onTop && head.boxAbove && head.full, `${label}: with its top scrolled away, its options button stays in sight over it`, head);
}
run(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const probe = await wsClient("probe");
  const p = await device();
  await p.viewport(1440, 900);
  await signIn(p, "Desktop");
  await p.theme("dark");

  // ── drawn in the chat ─────────────────────────────────────────────────
  console.log("— a comparison, drawn in the chat");
  const chat = (await probe.rpc("create_session", {})).result;
  const C = await openChat(p, chat.id);
  const sel = (s) => `[data-pane-id="${C}"] ${s}`;
  const tiles0 = await tilesOfKind(p, "whiteboard");
  await send(p, C, "draw a comparison of the three e-readers");
  await idle(probe, chat.id);
  const v1 = await waitFor(async () => { const v = await lastVisual(p, C); return v?.ready ? v : null; }, 10000);
  check(!!v1 && !!v1.frame, "the visual is drawn in the chat, in a frame", v1);
  check(v1?.frame?.sandbox === "allow-scripts" && v1?.frame?.allow === "", "…sandboxed: scripts only, no origin of its own, nothing allowed", v1?.frame);
  check(/\/board\/wb_[a-z0-9]+\/[A-Za-z0-9]+\/\?/.test(v1?.frame?.src ?? "") && /[?&]inline=1/.test(v1.frame.src) && /[?&]bg=[0-9a-f]{6,8}/.test(v1.frame.src), "…on the board page, inline, with the app's colours", v1?.frame?.src);
  check((await tilesOfKind(p, "whiteboard")) === tiles0, "…and no tile came up");
  const col = await p.eval(`(() => { const t = document.querySelector('${sel(".transcript-inner")}'); const m = [...document.querySelectorAll('${sel(".msg-assistant")}')].pop(); return { inner: t?.getBoundingClientRect().width ?? 0, msg: m?.getBoundingClientRect().width ?? 0 }; })()`);
  check(v1 && v1.w >= Math.max(col.msg, 200) * 0.97, "full width of the message column", { visual: v1?.w, col });
  check(v1 && v1.frame.h > 200 && v1.frame.h < 600 && Math.abs(v1.frame.h - 280) > 4, "as tall as its content (not a fixed box)", v1?.frame?.h);
  let fr = v1 ? await frameSession(p, v1.board) : null;
  const inside = fr ? await waitFor(() => fr.eval(`(() => { const bars = document.querySelectorAll('svg rect').length; return bars > 8 ? { bars, bg: getComputedStyle(document.documentElement).getPropertyValue('--tessera-bg').trim(), scheme: getComputedStyle(document.documentElement).colorScheme, keys: document.querySelectorAll('.tc-key').length, h: document.documentElement.scrollHeight, inner: innerHeight } : null; })()`), 6000) : null;
  const bgHex = await p.eval(`__mod('lib/visualFrame.ts').then(m => m.hexColour(getComputedStyle(document.querySelector('${sel(".ivis")}')).backgroundColor))`);
  check(!!inside && inside.keys === 3, "the chart helper drew it (bars and a legend of three)", inside);
  check(inside && inside.bg === `#${bgHex}`, "…on the card's own colour", { inside: inside?.bg, card: bgHex });
  check(inside && inside.scheme === "dark", "…in the dark theme", inside?.scheme);
  check(inside && Math.abs(inside.h - inside.inner) <= 2, "the frame fits the page: nothing to scroll inside", inside);
  await fr?.detach();
  await scrollTo(p, sel(".ivis"));
  await sleep(300);
  await paneShot(p, C, "desktop-dark");

  console.log("— light");
  await p.theme("light");
  const lightV = await waitFor(async () => { const v = await lastVisual(p, C); return v?.ready && /theme=light/.test(v.frame?.src ?? "") ? v : null; }, 8000);
  check(!!lightV, "switching to light redraws it in light", lightV?.frame?.src);
  fr = lightV ? await frameSession(p, "theme=light") : null;
  const lightInside = fr ? await waitFor(() => fr.eval(`getComputedStyle(document.documentElement).colorScheme === 'light' ? getComputedStyle(document.documentElement).getPropertyValue('--tessera-fg').trim() : null`), 5000) : null;
  check(!!lightInside, "…its page is light too", lightInside);
  await fr?.detach();
  await scrollTo(p, sel(".ivis"));
  await sleep(300);
  await paneShot(p, C, "desktop-light");
  await p.theme("dark");
  await sleep(600);

  // ── the same id, updated ──────────────────────────────────────────────
  console.log("— updating the same visual");
  const first = v1?.call;
  await send(p, C, "draw it again with the Onyx Go added");
  await idle(probe, chat.id);
  const v2 = await waitFor(async () => { const all = await visuals(p, C); const v = all.pop(); return v && v.call !== first && v.ready ? { v, all } : null; }, 10000);
  check(!!v2 && v2.v.board === v1?.board, "the newest call draws the same board", v2 && { board: v2.v.board, was: v1?.board });
  check(v2 && v2.all.length === 0, "…only once: the earlier call no longer draws it", v2?.all.length);
  const moved = await p.eval(`[...document.querySelectorAll('${sel(".ivis-moved")}')].map(e => e.textContent)`);
  check(moved.length === 1 && /updated further down/.test(moved[0]), "…it says where it went, in one line", moved);
  const bv = (await boards()).boards.find((b) => b.id === v1?.board);
  check(bv?.version === 2, "one board, now version 2", bv?.version);
  fr = v2 ? await frameSession(p, v2.v.board) : null;
  const keys2 = fr ? await waitFor(() => fr.eval(`document.querySelectorAll('.tc-key').length === 4 ? 4 : null`), 6000) : null;
  check(keys2 === 4, "…and the visual shows the new version", keys2);
  await fr?.detach();
  await p.eval(`document.querySelector('${sel(".transcript")}').scrollTop = 0`);
  await sleep(200);
  await p.clickText(sel(".ivis-moved .link-btn"), "Show");
  await sleep(900);
  const seen = await p.eval(`(() => { const v = [...document.querySelectorAll('${sel(".ivis")}')].pop(); const t = document.querySelector('${sel(".transcript")}').getBoundingClientRect(); const r = v.getBoundingClientRect(); return r.bottom > t.top && r.top < t.bottom; })()`);
  check(seen, "Show scrolls to it");

  // ── a visual that tries to get out ─────────────────────────────────────
  console.log("— escape attempts");
  await fetch(`${MOCK}/__mock/probes`, { method: "DELETE" });
  const pages0 = (await p.conn.send("Target.getTargets")).targetInfos.filter((t) => t.type === "page").length;
  const appUrl = await p.eval("location.href");
  const answers0 = (await boards()).answers.length;
  await send(p, C, "draw the escape test and place it in the answer");
  await idle(probe, chat.id);
  const ve = await waitFor(async () => { const v = await lastVisual(p, C); return v?.title === "Escape attempts" && v.frame ? v : null; }, 10000);
  check(!!ve && await p.eval(`!!document.querySelector('${sel(`.md-answer [data-board="${ve?.board}"] iframe[sandbox="allow-scripts"]`)}')`), "the isolation checks use the frame placed inside the answer");
  fr = ve ? await frameSession(p, ve.board) : null;
  const results = fr ? await waitFor(() => fr.eval(`window.__results && Object.keys(window.__results).length >= 20 ? window.__results : null`), 8000) : null;
  const open = results ? Object.entries(results).filter(([, v]) => v !== "blocked") : null;
  check(!!results && open.length === 0, "every try inside the visual is blocked", { open, count: results && Object.keys(results).length });
  // The composer keeps the keyboard while the visual keeps grabbing it.
  await ws(p, `m.focusComposer('${C}')`);
  await p.type("still mine");
  await sleep(700);
  const kb = await p.eval(`(() => { const a = document.activeElement; const box = document.querySelector('${sel("textarea")}'); return { tag: a?.tagName, inPane: !!a?.closest('[data-pane-id="${C}"]'), text: box?.value ?? null }; })()`);
  check(kb.tag !== "IFRAME" && /still mine/.test(kb.text ?? ""), "the composer keeps the keyboard", kb);
  await ws(p, `m.setDraft('${C}', '')`);
  await sleep(600);
  check((await probes()).length === 0, "nothing reached a reachable address (other origin or the page's own)", await probes());
  check((await p.eval("location.href")) === appUrl, "the app's page stayed where it was");
  check((await p.conn.send("Target.getTargets")).targetInfos.filter((t) => t.type === "page").length === pages0, "no window opened");
  check((await boards()).answers.length === answers0, "a made-up answer message did nothing");
  const listeners = await (async () => {
    const { result } = await p.send("Runtime.evaluate", { expression: "window" });
    const l = await p.send("DOMDebugger.getEventListeners", { objectId: result.objectId });
    return l.listeners.filter((x) => x.type === "message").length;
  })();
  check(listeners === 1, "the app listens for messages in one place only (the visuals' sizes)", listeners);
  const veNow = await lastVisual(p, C);
  check(veNow && veNow.boxH <= 1600, "a made-up height of 99999 is capped", veNow?.boxH);
  await scrollTo(p, sel(".ivis:last-of-type"));
  await sleep(200);
  await paneShot(p, C, "desktop-escape");
  // Last: it leaves for another page.
  await fr?.eval(`window.__leave()`).catch(() => {});
  await fr?.detach();
  const stopped = await waitFor(async () => { const v = await lastVisual(p, C); return v?.note && /tried to open another page/.test(v.note) ? v : null; }, 5000);
  check(!!stopped && !stopped.frame, "leaving for another page stops it", stopped?.note);
  check(!(await probes()).some((x) => /k=self/.test(x.query)), "…and that page never loaded", await probes());

  // A real second board document loads even if the first never reports a height.
  await p.eval(`(() => {
    const loads = [], sizes = [];
    const load = (e) => {
      if (e.isTrusted && e.target.matches?.('.md-answer iframe.ivis-frame[title="Next page sample"]')) loads.push(e.target.contentWindow);
    };
    const size = (e) => {
      if (e.origin === 'null' && e.data?.tessera === 'size' && Number.isFinite(e.data.height)) sizes.push(e.source);
    };
    document.addEventListener('load', load, true);
    window.addEventListener('message', size);
    window.readNextPage = () => {
      document.removeEventListener('load', load, true);
      window.removeEventListener('message', size);
      return { loads: loads.length, same: loads.length > 1 && loads.every(w => w === loads[0]), sizes: sizes.filter(w => loads.includes(w)).length };
    };
  })()`);
  await send(p, C, 'draw the next page sample and place it in the answer');
  await idle(probe, chat.id);
  const next = await waitFor(async () => { const v = await lastVisual(p, C); return v?.title === 'Next page sample' && v.note?.includes('tried to open another page') ? v : null; }, 5000);
  const trace = await p.eval('window.readNextPage()');
  check(trace.loads === 2 && trace.same && trace.sizes === 0, 'two documents loaded in the same frame without a size report', trace);
  check(!!next && !next.frame, 'the second document does not stay and the notice shows', next);

  // ── made-up sizes, other frames, the app's own messages ───────────────
  console.log("— spoofed sizes");
  const compareH = async () => (await visuals(p, C)).find((v) => v.board === v1?.board)?.boxH;
  const before = await compareH();
  await send(p, C, "draw the size spoof");
  await idle(probe, chat.id);
  const vs = await waitFor(async () => { const v = await lastVisual(p, C); return v?.title === "Size spoofer" && v.ready ? v : null; }, 8000);
  await sleep(2600);
  const vsNow = (await visuals(p, C)).find((v) => v.board === vs?.board);
  check(vsNow && vsNow.boxH >= 32 && vsNow.boxH <= 1600, "its own made-up sizes stay within the caps", vsNow?.boxH);
  check((await compareH()) === before, "messages it sends to other frames change nothing there", { before, after: await compareH() });
  await p.eval(`window.postMessage({ tessera: 'size', height: 7 }, '*')`);
  await sleep(400);
  check((await compareH()) === before, "the app's own window can't resize a visual", await compareH());

  console.log("— a page that chases its own height");
  await send(p, C, "draw the full height page");
  await idle(probe, chat.id);
  const vg = await waitFor(async () => { const v = await lastVisual(p, C); return v?.title === "Full height" && v.ready ? v : null; }, 8000);
  await sleep(2500);
  const g1 = (await lastVisual(p, C))?.boxH;
  await sleep(1200);
  const g2 = (await lastVisual(p, C))?.boxH;
  check(!!vg && g1 === g2 && g2 <= 700, "it is frozen at a sensible height instead of growing without end", { g1, g2 });

  console.log("— a very long page");
  await send(p, C, "draw the long list");
  await idle(probe, chat.id);
  // Batch 31: capped at most of the chat's height (was 1600 px), never the whole screen.
  await tallStaysAVisual(p, C, "desktop", { sticky: false });

  // ── actions ───────────────────────────────────────────────────────────
  console.log("— Full screen, Save, More");
  const cmp = (await visuals(p, C)).findIndex((v) => v.board === v1?.board);
  // The chat follows its end until the reader scrolls away (as a reader would, then to the visual; again
  // after its tile closes, when the chat takes the whole width again).
  const btn = async (label, index = cmp) => {
    const at = `(() => { const v = [...document.querySelectorAll('${sel(".ivis")}')][${index}]; return v?.querySelector('[aria-label="${label}"]') ?? null; })()`;
    if (!(await p.eval(`!!${at}`))) return null;
    await readEarlier(p, sel(".transcript"));
    await p.eval(`${at}.scrollIntoView({ block: 'center' })`);
    await sleep(400);
    return p.eval(`(() => { const r = ${at}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2, r.width, r.height]; })()`);
  };
  const menu = async (index = cmp) => {
    const b = await btn("Visual options", index);
    if (b) await p.mouse(b[0], b[1]);
  };
  await menu();
  await p.clickText('.menu-item', 'Full screen');
  const tile = await waitFor(() => ws(p, `return m.paneShowingBoard('${v1?.board}')`), 4000);
  check(!!tile, "Full screen opens it in its tile", tile);
  if (tile) {
    await ws(p, `m.closePane('${tile}')`);
    await sleep(400);
  }
  const dl = path.join(SCRATCH, "downloads-inline-visuals");
  fs.rmSync(dl, { recursive: true, force: true });
  fs.mkdirSync(dl, { recursive: true });
  await p.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: dl });
  const names = [];
  const off = p.on("Page.downloadWillBegin", (e) => names.push(e.suggestedFilename));
  await menu();
  await p.clickText('.menu-item', 'Save');
  await waitFor(async () => names.length > 0 && fs.readdirSync(dl).length > 0, 5000);
  off();
  const saved = fs.readdirSync(dl).map((f) => fs.readFileSync(path.join(dl, f), "utf8"))[0] ?? "";
  check(/\.html$/.test(names[0] ?? "") && saved.includes("default-src 'none'") && saved.includes("connect-src 'none'"), "Save keeps it as a page that still allows no network", { names, start: saved.slice(0, 160) });
  const wrapper = await p.eval(`(() => { const d = new DOMParser().parseFromString(${JSON.stringify(saved)}, 'text/html'); const f = d.querySelectorAll('iframe'); const inner = f[0]?.getAttribute('srcdoc') ?? ''; return { scripts: d.querySelectorAll('script').length, frames: f.length, sandbox: f[0]?.getAttribute('sandbox'), innerScript: inner.includes('<script'), innerPolicy: inner.includes("connect-src 'none'") }; })()`);
  check(wrapper.scripts === 0 && wrapper.frames === 1 && wrapper.sandbox === "allow-scripts" && wrapper.innerScript && wrapper.innerPolicy, "…with the agent's page only inside a sandboxed frame (scripts, nothing else)", wrapper);
  await menu();
  await sleep(300);
  const items = await p.eval(`[...document.querySelectorAll('.menu-pop .menu-item .menu-label')].map(e => e.textContent)`);
  check(items.includes("Ask about this") && items.includes("Copy HTML") && items.some((l) => /^Delete/.test(l)), "More has Ask about this, Copy and Delete", items);
  await p.clickText(".menu-item", "Delete visual");
  await sleep(300);
  await p.clickText(".modal button", "Delete whiteboard");
  await sleep(900);
  check(!(await boards()).boards.some((x) => x.id === v1?.board), "Delete removes it");
  check(await p.eval(`[...document.querySelectorAll('${sel(".board-card")}')].some(c => c.textContent.includes('Deleted'))`), "…and its place in the chat says so");
  check(!(await p.eval(`[...document.querySelectorAll('${sel(".ivis")}')].some(v => v.dataset.board === '${v1?.board}')`)), "…no visual left for it");

  // ── a saved page, opened in a browser, that tries to leave ─────────────
  console.log("— a saved page that tries to leave");
  await send(p, C, "draw the leaving page");
  await idle(probe, chat.id);
  const leaving = await waitFor(async () => { const all = await visuals(p, C); const i = all.findIndex((v) => v.title === "Leaving page"); return i >= 0 ? i + 1 : null; }, 8000);
  fs.rmSync(dl, { recursive: true, force: true });
  fs.mkdirSync(dl, { recursive: true });
  if (leaving) {
    await menu(leaving - 1);
    await p.clickText('.menu-item', 'Save');
  }
  const file = await waitFor(async () => fs.readdirSync(dl).find((f) => f.endsWith(".html")) ?? null, 5000);
  await fetch(`${MOCK}/__mock/probes`, { method: "DELETE" });
  const sp = await device();
  const url = file ? `file://${path.join(dl, file)}` : "about:blank";
  // Its script runs at once; its refresh comes after 2 s (and is refused: the frame then shows an error page).
  await sp.goto(url, 600);
  // The frame's page: in this page's own frame tree, or (sandboxed frames may get a process of their own) its target.
  const tree = await sp.send("Page.getFrameTree");
  const inner = tree.frameTree.childFrames?.[0]?.frame;
  let ran = null;
  if (inner) {
    const world = await sp.send("Page.createIsolatedWorld", { frameId: inner.id });
    ran = (await sp.send("Runtime.evaluate", { expression: "document.body ? document.body.textContent : ''", contextId: world.executionContextId, returnByValue: true })).result.value;
  } else {
    const fr = await frameSession(sp, "about:srcdoc");
    ran = fr ? await fr.eval("document.body ? document.body.textContent : ''") : null;
    await fr?.detach();
  }
  await sleep(2600);
  const now = decodeURI(await sp.eval("location.href"));
  check(!!file && now === url, "opened in a browser, a saved page that tries to leave stays where it is", { file, now, frame: await sp.eval(`!!document.querySelector('iframe[sandbox="allow-scripts"]')`) });
  check(/Its script ran/.test(ran ?? ""), "…its own script still runs, inside the frame", ran);
  check(!(await probes()).some((x) => /k=saved/.test(x.query)), "…and nothing it aims at is reached (refresh, top navigation, popup)", await probes());
  await sp.close();

  // In a chat that goes on below it, a very tall visual's title bar stays over it (a chat of its own: opened
  // again, this chat would draw its escape test's page once more).
  console.log("— a very tall visual with more below it");
  const tallChat = await mock("/__mock/visual-chat", { count: 2, kinds: ["tall", "compare"] });
  await tallStaysAVisual(p, await openChat(p, tallChat.session.id), "desktop");

  // ── long chats, history and reload ────────────────────────────────────
  console.log("— a long chat with many visuals");
  const seeded = await mock("/__mock/visual-chat", { count: 24, kinds: ["compare", "line", "kpi"] });
  const L = await openChat(p, seeded.session.id);
  const lsel = (s) => `[data-pane-id="${L}"] ${s}`;
  await sleep(1500);
  const counts = await p.eval(`({ shown: document.querySelectorAll('${lsel(".ivis")}').length, frames: document.querySelectorAll('${lsel("iframe.ivis-frame")}').length })`);
  check(counts.shown >= 10 && counts.frames > 0 && counts.frames <= 8, "only the visuals near what you see have frames", counts);
  const near = await waitFor(async () => { const v = await lastVisual(p, L); return v?.ready ? v : null; }, 8000);
  check(!!near, "the newest one is drawn", near);
  // Up to the top, as a reader would (a chat at its end follows the end).
  await readEarlier(p, lsel(".transcript"));
  await sleep(9500);
  const after = await p.eval(`(() => { const t = document.querySelector('${lsel(".transcript")}').getBoundingClientRect(); return [...document.querySelectorAll('${lsel(".ivis")}')].map(v => ({ far: v.getBoundingClientRect().top - t.bottom > 2000, frame: !!v.querySelector('iframe') })); })()`);
  check(after.some((v) => v.far) && after.filter((v) => v.far).every((v) => !v.frame), "visuals far away let their frames go", after.filter((v) => v.far).length);
  check(after.some((v) => !v.far && v.frame), "…while those near the top have theirs", after.filter((v) => v.frame).length);
  await p.eval(`document.querySelector('${lsel(".transcript")}').scrollTop = 1e9`);
  await sleep(1500);
  const lastH = (await lastVisual(p, L))?.boxH;
  const heights = await p.eval(`localStorage.getItem('tessera.visualHeights') || ''`);
  check(heights.includes(near?.board ?? "@@"), "their heights are remembered", heights.slice(0, 80));
  await p.reload(2500);
  await p.waitFor(`document.querySelector('.workspace')`, 20000);
  const L2 = await openChat(p, seeded.session.id);
  const back = await waitFor(async () => { const v = await lastVisual(p, L2); return v?.ready ? v : null; }, 10000);
  check(!!back && back.board === near?.board, "after a reload the visuals are back from history", back?.board);
  check(back && Math.abs(back.boxH - lastH) <= 2, "…at the same height", { before: lastH, after: back?.boxH });

  // ── older calls resolve safe visuals inline ───────────────────────────────────────
  console.log("— a call from before (no inline)");
  const legacy = await mock("/__mock/visual-chat", { study: true, legacy: true });
  const old = await openChat(p, legacy.session.id);
  await sleep(1000);
  const oldView = await p.eval(`({ cards: document.querySelectorAll('[data-pane-id="${old}"] .board-card').length, visuals: document.querySelectorAll('[data-pane-id="${old}"] .ivis').length })`);
  check(oldView.cards === 0 && oldView.visuals === 1, "a visual without `inline` draws in the chat", oldView);
  console.log("desktop errors:", p.errors);
  check(!p.errors.length, "no page errors (desktop)");
  await p.close();

  // ── phones and the Fold ───────────────────────────────────────────────
  for (const [label, w, h, dpr] of [["phone", 412, 915, 2.625], ["cover", 344, 882, 2.625], ["fold", 690, 829, 2.625]]) {
    for (const theme of label === "phone" ? ["dark", "light"] : ["dark"]) {
      console.log(`— ${label} ${theme}`);
      await mock("/__mock/reset");
      await mock("/__mock/mosaics/reset");
      const m = await device();
      await m.viewport(w, h, true, dpr);
      await signIn(m, `Phone ${label}`);
      await m.theme(theme);
      const s = await mock("/__mock/visual-chat", { count: 3, kinds: ["compare", "notes", "kpi"] });
      const P = await openChat(m, s.session.id);
      const psel = (x) => `[data-pane-id="${P}"] ${x}`;
      await sleep(1200);
      const pv = await waitFor(async () => { const all = await visuals(m, P); return all.length === 3 && all.filter((v) => v.frame).every((v) => v.ready) ? all : null; }, 10000);
      check(!!pv, `${label}: three visuals drawn`, pv?.map((v) => [v.title, v.ready, v.boxH]));
      const fit = await m.eval(`(() => { const pane = document.querySelector('[data-pane-id="${P}"]').getBoundingClientRect(); return [...document.querySelectorAll('${psel(".ivis")}')].map(v => { const r = v.getBoundingClientRect(); return { left: r.left >= pane.left - 1, right: r.right <= pane.right + 1, w: r.width }; }); })()`);
      check(fit.every((f) => f.left && f.right), `${label}: they fit the screen's width`, fit);
      const targets = await m.eval(`[...document.querySelectorAll('${psel(".ivis-act")}')].map(b => { const r = b.getBoundingClientRect(); return Math.min(r.width, r.height); })`);
      check(targets.length && targets.every((t) => t >= 44), `${label}: actions are big enough to tap`, targets.slice(0, 3));
      // A very tall one on this screen.
      const tall = await mock("/__mock/visual-chat", { count: 2, kinds: ["tall", "compare"] });
      const T = await openChat(m, tall.session.id);
      await sleep(1200);
      await tallStaysAVisual(m, T, label);
      const back = await openChat(m, s.session.id);
      await sleep(900);
      check(back === P, `${label}: back in the first chat, in its tile`, { back, P });
      await readEarlier(m, psel(".transcript"));
      await scrollTo(m, psel(".ivis"));
      await sleep(400);
      await m.shot(path.join(OUT, `${label}-${theme}.png`));
      if (label === "phone" && theme === "dark") {
        const fb = await m.eval(`(() => { const b = document.querySelector('${psel(".ivis [aria-label=\"Visual options\"]")}'); const r = b.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
        await m.tap(fb[0], fb[1]);
        const item = await m.box('.menu-item');
        await m.tap(item.cx, item.cy);
        await sleep(900);
        const focused = await ws(m, `const f = m.workspace.focused(); return m.workspace.panes[f]?.content?.type`);
        check(focused === "whiteboard", "phone: Full screen goes to the visual's own page", focused);
        await m.shot(path.join(OUT, `phone-fullscreen-${theme}.png`));
      }
      console.log(`${label} errors:`, m.errors);
      check(!m.errors.length, `no page errors (${label} ${theme})`);
      await m.close();
    }
  }
  probe.close();
  finish();
});
