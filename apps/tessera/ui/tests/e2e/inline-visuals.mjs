// Visuals drawn right in the chat (the agent's `whiteboard show` of HTML, notes or a picture): full width of
// the message column, drawn at once, as tall as their content, with one action to enlarge it and reach Save and other actions. Checked here:
//   · drawn in place, in a sandboxed frame (scripts only, no origin of its own) on the board page with the
//     app's colours, no tile popping up; light and dark; desktop, phone, folded and unfolded phone;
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
    return { call: v.dataset.visualCall, board: v.dataset.board, title: v.querySelector('.ivis-title > span')?.textContent ?? '', w: r.width, top: r.top,
      frame: f ? { sandbox: f.getAttribute('sandbox'), src: f.src, allow: f.getAttribute('allow'), h: f.getBoundingClientRect().height } : null,
      ready: !!box?.classList.contains('ready'), boxH: box ? box.getBoundingClientRect().height : null,
      note: v.querySelector('.ivis-line')?.textContent ?? null, bodyH: v.querySelector('.ivis-body')?.clientHeight ?? 0, prose: !!v.querySelector('.ivis-prose'), img: !!v.querySelector('.ivis-image img') };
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
/** A page taller than its share of the chat shows that much of it and offers the rest in place;
 * nothing in the chat scrolls but the chat. In full view it scrolls, but never over the app's own
 * Back and Options controls. */
async function tallStaysAVisual(p, pane, label, title = 'A long list 1') {
  const root = `[data-pane-id="${pane}"]`;
  const card = `${root} .ivis:has(iframe[title="${title}"])`;
  const full = '.inline-full.whole';
  await p.waitFor(`document.querySelector('${card} .ivis-frame-box.ready iframe')?.checkVisibility({ opacityProperty: true })`);
  const before = await tilesOfKind(p, 'whiteboard');
  const size = await p.eval(`(() => {
    const v = document.querySelector('${card}'), f = v.querySelector('iframe');
    // The way back takes a row of its own while the reader is elsewhere: the frame was capped without it.
    const back = v.closest('[data-pane-id]').querySelector('.jump-latest')?.offsetHeight ?? 0;
    const chat = v.closest('.transcript').clientHeight + back;
    return { h: f.clientHeight, body: v.querySelector('.ivis-body').clientHeight, cap: Math.floor(chat * .8), back, shown: f.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
      title: v.querySelector('.ivis-title > span').textContent,
      note: v.querySelector('.ivis-line')?.textContent, more: v.querySelector('.ivis-more')?.textContent.trim(), moreH: v.querySelector('.ivis-more')?.clientHeight };
  })()`);
  const inner = await frameSession(p, await p.eval(`document.querySelector('${card}').dataset.board`));
  const scrolls = await inner?.eval(`document.scrollingElement.scrollHeight > innerHeight + 1`);
  await inner?.detach();
  check(size.body <= size.cap && size.body > 100 && size.h > size.body + 100 && !size.note &&
      size.more === 'Show all' && size.moreH >= 44 && size.shown && size.title === title && scrolls === false,
    `${label} a tall visual shows its share, offers the rest and never scrolls inside`, { ...size, scrolls });
  await readEarlier(p, `${root} .transcript`);
  await scrollTo(p, card);
  await sleep(350);
  await p.click(`${card} .figure-open`);
  await p.waitFor(`document.querySelector('${full} .ivis-frame-box.ready iframe')`);
  const frame = await p.eval(`document.querySelector('${full} iframe').src`);
  // The same page can be mounted twice (the chat's frame is live behind the reader now). Inspect the
  // viewport in the reader, once its frame has grown to the page's height (a frame or two after it is ready).
  let scrolled = false;
  for (let i = 0; i < 20 && !scrolled; i++) {
    const frames = (await p.conn.send('Target.getTargets')).targetInfos.filter(t => t.type === 'iframe' && t.url === frame);
    for (const t of frames) {
      const { sessionId } = await p.conn.send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
      const result = await p.conn.send('Runtime.evaluate', { expression: `innerHeight > 1600 && document.scrollingElement.scrollHeight <= innerHeight + 1` }, sessionId);
      scrolled ||= result.result.value;
      await p.conn.send('Target.detachFromTarget', { sessionId });
    }
    if (!scrolled) await sleep(150);
  }
  check(scrolled && (await tilesOfKind(p, 'whiteboard')) === before, `${label} the enlarged frame is as tall as its page, in this chat`);
  const head = await p.eval(`(() => {
    const reader = document.querySelector('${full}');
    reader.querySelector('.figure-scroll').scrollTop = 180;
    return reader.querySelector('iframe').getBoundingClientRect().top < reader.getBoundingClientRect().top &&
      ['.reader-back', '[aria-label="Visual options"]'].every(s => {
        const btn = reader.querySelector(s), r = btn.getBoundingClientRect();
        return r.top >= 0 && r.bottom <= innerHeight && btn.contains(document.elementFromPoint(r.x+r.width/2, r.y+r.height/2));
      });
  })()`);
  check(head, `${label} Back and Options stay in view above a scrolled page`);
  await p.click(`${full} .reader-back`);
  await p.waitFor(`!document.querySelector('${full}')`);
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
  // The answer did not place this comparison, so it shows under the answer's prose (lib/transcript.ts):
  // the last thing drawn takes its own height, with no partial view and nothing to open.
  check(v1 && v1.boxH > 281 && !v1.note,
    'its first showing comes under the answer at its own height, with nothing cut', v1);
  let fr = v1 ? await frameSession(p, v1.board) : null;
  const inside = fr ? await waitFor(() => fr.eval(`(() => { const bars = document.querySelectorAll('svg rect').length; return bars > 8 ? { bars, bg: getComputedStyle(document.documentElement).getPropertyValue('--tessera-bg').trim(), scheme: getComputedStyle(document.documentElement).colorScheme, keys: document.querySelectorAll('.tc-key').length, h: document.documentElement.scrollHeight, inner: innerHeight } : null; })()`), 6000) : null;
  const bgHex = await p.eval(`__mod('lib/visualFrame.ts').then(m => m.hexColour(getComputedStyle(document.querySelector('${sel(".ivis")}')).backgroundColor))`);
  check(!!inside && inside.keys === 3, "the chart helper drew it (bars and a legend of three)", inside);
  check(inside && inside.bg === `#${bgHex}`, "…on the card's own colour", { inside: inside?.bg, card: bgHex });
  check(inside && inside.scheme === "dark", "…in the dark theme", inside?.scheme);
  check(inside && inside.h <= inside.inner + 1, "…and the whole chart shows without scrolling inside", inside);
  await fr?.detach();
  // Shown again (another chat, then back): the frame has the chart's own height from the start.
  const between = (await probe.rpc("create_session", {})).result;
  await openChat(p, between.id);
  await openChat(p, chat.id);
  const v1b = await waitFor(async () => { const v = await lastVisual(p, C); return v?.ready ? v : null; }, 10000);
  fr = v1b ? await frameSession(p, v1b.board) : null;
  const again = fr ? await waitFor(() => fr.eval(`(() => document.querySelectorAll('svg rect').length > 8 ? { h: document.documentElement.scrollHeight, inner: innerHeight } : null)()`), 6000) : null;
  check(!!v1b && Math.abs(v1b.frame.h - 280) > 4 && v1b.frame.h < 600 && !!again && Math.abs(again.h - again.inner) <= 2,
    "shown again, its frame is as tall as its content: nothing to scroll inside", { h: v1b?.frame?.h, again });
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
  check(moved.length === 1 && /updated below$/.test(moved[0]), "…it says where it went, in one line", moved);
  const bv = (await boards()).boards.find((b) => b.id === v1?.board);
  check(bv?.version === 2, "one board, now version 2", bv?.version);
  fr = v2 ? await frameSession(p, v2.v.board) : null;
  const keys2 = fr ? await waitFor(() => fr.eval(`document.querySelectorAll('.tc-key').length === 4 ? 4 : null`), 6000) : null;
  check(keys2 === 4, "…and the visual shows the new version", keys2);
  await fr?.detach();
  await p.eval(`document.querySelector('${sel(".transcript")}').scrollTop = 0`);
  await sleep(200);
  await p.click(sel(".ivis-moved"));
  await sleep(900);
  const seen = await p.eval(`(() => { const v = [...document.querySelectorAll('${sel(".ivis")}')].pop(); const t = document.querySelector('${sel(".transcript")}').getBoundingClientRect(); const r = v.getBoundingClientRect(); return r.bottom > t.top && r.top < t.bottom; })()`);
  check(seen, "a click on it scrolls there");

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
  const veNow = await lastVisual(p, C), innerH = await p.eval("innerHeight");
  check(veNow && veNow.boxH <= 20000 && veNow.bodyH <= innerH, "a made-up height of 99999 is capped, and takes its share of the chat like any other", { page: veNow?.boxH, shown: veNow?.bodyH });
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
  check(trace.loads === 2 && trace.same, 'two documents loaded in the same frame', trace);
  check(!!next && !next.frame, 'the second document does not stay and the notice shows', next);

  // ── made-up sizes, other frames, the app's own messages ───────────────
  console.log("— spoofed sizes");
  const compareH = async () => (await visuals(p, C)).find((v) => v.board === v1?.board && v.bodyH)?.bodyH;
  const before = await compareH();
  await send(p, C, "draw the size spoof");
  await idle(probe, chat.id);
  const vs = await waitFor(async () => { const v = await lastVisual(p, C); return v?.title === "Size spoofer" && v.ready ? v : null; }, 8000);
  await sleep(2600);
  const vsNow = (await visuals(p, C)).find((v) => v.board === vs?.board);
  check(vsNow && vsNow.boxH >= 32 && vsNow.boxH <= 20000 && vsNow.bodyH <= innerH, "its own made-up sizes stay within the caps", { page: vsNow?.boxH, shown: vsNow?.bodyH });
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
  // Capped at most of the chat's height, never the whole screen.
  await tallStaysAVisual(p, C, "desktop", "A long list");

  // ── actions ───────────────────────────────────────────────────────────
  console.log("— Full screen, Save, More");
  const enlarge = async (board = v1.board) => {
    const button = sel(`.ivis[data-board="${board}"] .figure-open`);
    // Scroll back only for the old comparison. The new page is already in view.
    // Going to the top would pin the reader there as the frames settle.
    if (board === v1.board) {
      await readEarlier(p, sel(".transcript"));
      await scrollTo(p, button);
    }
    const point = await waitFor(() => p.eval(`(() => {
      const b = document.querySelector('${button}');
      if (!b) return null;
      const r = b.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
      return b.contains(document.elementFromPoint(x, y)) ? [x, y] : null;
    })()`));
    if (!point) throw new Error(`Visual options not in reach for ${board}`);
    await p.mouse(...point);
  };
  const full = '.inline-full.whole';
  await enlarge();
  await p.waitFor(`document.querySelector('${full} .ivis-frame-box.ready iframe')`);
  check((await tilesOfKind(p, 'whiteboard')) === tiles0 && await p.eval(`document.querySelector('${full} iframe').src.includes('/${v1.board}/')`), 'Enlarge opens this visual in the original chat without a tile');
  const menu = async (board) => {
    if (board) await enlarge(board);
    await p.click(full + ' [aria-label="Visual options"]');
  };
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
  const leaving = await waitFor(async () => (await visuals(p, C)).find((v) => v.title === "Leaving page" && v.ready), 8000);
  fs.rmSync(dl, { recursive: true, force: true });
  fs.mkdirSync(dl, { recursive: true });
  if (leaving) {
    await menu(leaving.board);
    check(await p.eval(`[...document.querySelectorAll('.menu-item .menu-label')].some(e => e.textContent === 'Save')`), "the newly drawn page offers Save after deleting another visual");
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

  // In a chat that goes on below it, an oversized list is an Open action.
  // The enlarged list keeps the reader's controls on screen while it scrolls.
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
  const lastH = (await lastVisual(p, L))?.bodyH;
  const heights = await p.eval(`localStorage.getItem('tessera.visualHeights') || ''`);
  check(heights.includes(near?.board ?? "@@"), "their heights are remembered", heights.slice(0, 80));
  await p.reload(2500);
  await p.waitFor(`document.querySelector('.workspace')`, 20000);
  const L2 = await openChat(p, seeded.session.id);
  const back = await waitFor(async () => { const v = await lastVisual(p, L2); return v?.ready ? v : null; }, 10000);
  check(!!back && back.board === near?.board, "after a reload the visuals are back from history", back?.board);
  // The first showing had the default frame; after the reload it has the height remembered for it.
  const remembered = (() => { try { return JSON.parse(heights)[near?.board]?.[0]; } catch { return undefined; } })();
  const capNow = await p.eval(`(Math.floor(document.querySelector('[data-pane-id="${L2}"] .transcript').clientHeight * .8))`);
  check(back && typeof remembered === 'number' && Math.abs(back.bodyH - (remembered > capNow * 1.1 ? capNow : remembered)) <= 2, "…at the height remembered for them", { before: lastH, after: back?.bodyH, remembered });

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

  // ── phones, folded and unfolded ───────────────────────────────────────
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
      check(!!pv && pv.filter(v => v.ready && v.frame).length === 2 && pv.some(v => v.prose), `${label}: three visuals drawn`, pv?.map((v) => [v.title, v.ready, v.boxH]));
      const fit = await m.eval(`(() => { const pane = document.querySelector('[data-pane-id="${P}"]').getBoundingClientRect(); return [...document.querySelectorAll('${psel(".ivis")}')].map(v => { const r = v.getBoundingClientRect(); return { left: r.left >= pane.left - 1, right: r.right <= pane.right + 1, w: r.width }; }); })()`);
      check(fit.every((f) => f.left && f.right), `${label}: they fit the screen's width`, fit);
      const targets = await m.eval(`[...document.querySelectorAll('${psel(".ivis .figure-open")}')].map(b => { const r = b.getBoundingClientRect(); return Math.min(r.width, r.height); })`);
      check(targets.length === 3 && targets.every((t) => t >= 44), `${label}: actions are big enough to tap`, targets.slice(0, 3));
      // A frame fades in (opacity, 120 ms) once it is ready: measure it shown, not on its first faded frame.
      await m.waitFor(`document.querySelector('${psel('.ivis iframe')}')?.checkVisibility({opacityProperty:true, visibilityProperty:true})`, 3000).catch(() => {});
      const density = await m.eval(`(() => {
        const f = document.querySelector('${psel('.ivis iframe')}');
        return { dpr: devicePixelRatio, width: innerWidth, frame: f.clientWidth, visible: f.checkVisibility({opacityProperty:true, visibilityProperty:true}),
          fallback: !!document.querySelector('${psel('.ivis .ivis-line')}') };
      })()`);
      // The frame can have its final width while a chart drawn at startup still spans 600px.
      const child = await frameSession(m, s.boards[0]);
      const inside = await child?.eval(`({ dpr: devicePixelRatio, width: innerWidth, bars: document.querySelectorAll('svg rect').length,
        column: document.querySelector('#c')?.clientWidth, chart: document.querySelector('#c svg')?.getBoundingClientRect().width })`);
      const labels = await child?.eval(`Array.from(document.querySelectorAll('.tc svg > text'), t => {
        const { left, right, bottom, height } = t.getBoundingClientRect();
        const fits = height > 0 && right > left && left >= 0 && right <= innerWidth && bottom <= t.ownerSVGElement.getBoundingClientRect().bottom;
        return { name: t.textContent.trim().replace(/\\s+/g, ' '), left, right, fits };
      })`);
      await child?.detach();
      check(density.dpr === dpr && density.width === w && density.visible && !density.fallback && inside?.dpr === dpr && Math.abs(inside.width - density.frame) <= 1 &&
        inside.bars > 8 && Math.abs(inside.chart - inside.column) <= 1,
        `${label} at ${w}px and ${dpr}x the chart is drawn at the full frame width, not a fallback`, { density, inside });
      check(labels?.map(t => t.name).join('|') === 'Battery|Screen|Quiet turns|Price' &&
        labels.every((t, i) => t.fits && (!i || labels[i - 1].right <= t.left)),
        `${label} at ${w}px all four comparison labels are drawn without overlap`, labels);
      const broken = (await probe.rpc('create_session', {})).result;
      const brokenPane = await openChat(m, broken.id);
      await probe.rpc('send', { session_id: broken.id, content: [{ type: 'text', text: 'Draw the broken visual' }] });
      await m.waitFor(`document.querySelector('[data-pane-id="${brokenPane}"] .md-answer .ivis-frame-box.ready iframe')`, 15000);
      // A page wider than its column is drawn smaller, all of it (lib/visualFit.ts). Too small to
      // read, a tap enlarges it. This one is 760 px.
      await sleep(600);
      const overwide = await m.eval(`(() => {
        const v=document.querySelector('[data-pane-id="${brokenPane}"] .md-answer .ivis'), body = v.querySelector('.ivis-body');
        const f = v.querySelector('iframe');
        return { title: v.querySelector('.ivis-title > span').textContent, h: v.clientHeight, words: v.innerText.trim(),
          col: body.clientWidth, scroll: body.scrollWidth, w: Math.round(f.getBoundingClientRect().width), laid: f.clientWidth,
          shown: f.checkVisibility({opacityProperty:true}), zoom: !!v.querySelector('.ivis-zoom') };
      })()`);
      check(overwide.title === 'Storage report' && overwide.words === 'Storage report' && overwide.shown && overwide.laid >= 760 &&
        overwide.zoom === overwide.col / overwide.laid < 0.62 && Math.abs(overwide.w - overwide.col) <= 1 && overwide.scroll <= overwide.col + 1,
        `${label} the overwide page is drawn smaller, whole, without a word`, overwide);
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
        const fb = await m.box(psel('.ivis .figure-open'));
        await m.tap(fb.cx, fb.cy);
        await m.waitFor(`document.querySelector('.inline-full.whole .ivis-frame-box.ready iframe')`);
        const same = await ws(m, `return m.workspace.focused() === '${P}' && m.workspace.panes['${P}'].content.sessionId === '${s.session.id}'`);
        check(same && !(await tilesOfKind(m, 'whiteboard')), 'phone enlargement stays inside the original chat');
        await m.shot(path.join(OUT, `phone-fullscreen-${theme}.png`));
      }
      console.log(`${label} errors:`, m.errors);
      check(!m.errors.length, `no page errors (${label} ${theme})`);
      await m.close();
    }
  }
  await frameHolds();
  await pageFrames(probe);
  await shownPages(probe);
  await arrivals(probe);
  probe.close();
  finish();
});

// ── a figure's frame is decided once, when its slot is made ────────────────
// Opening a chat from history: from the moment a figure or a line is first seen,
// it stays within 1 px relative to the content (the figure's height too), through
// measuring, a late picture, failure and fallback. Nothing after a figure ever
// waits unseen. A figure seen before shows at once at
// the height it had; one never seen at this width has its kind's default frame.
const opening = 'The opening paragraph says what the figure below is about before it shows.';
const under = 'This paragraph sits under the figure and has to stay exactly where it first appeared.';
const closing = 'A last paragraph closes the answer, well after the figure and its frame.';
const placed = [opening, '```visual\n{board}\n```', under, closing].join('\n\n');
// Fits a phone's column, not a folded one's: the resize below breaks its fit.
const wide = '<div style="min-width:300px;padding:10px 12px"><h3 style="margin:0 0 6px">Lamps by room</h3><p style="margin:0">Cellar 4, dining room 2, kitchen 1. The garden switch takes the rest.</p></div>';

/** Only what moved more than 1 px, or changed height, in a followed run (failure details stay readable). */
const moved = (r) => ({
  lines: Object.fromEntries(Object.entries(r.lines).filter(([, v]) => v.dContent > 1)),
  figures: Object.fromEntries(Object.entries(r.figures).filter(([, v]) => v.dContent > 1 || v.dh > 1)),
});
/** The figures matching `keep`, and the lines from the first of them down (what a figure can move). */
function fromFigures(r, keep) {
  const figures = Object.fromEntries(Object.entries(r.figures).filter(([k]) => keep(k)));
  const top = Math.min(...Object.values(figures).map((f) => f.content));
  return { figures, lines: Object.fromEntries(Object.entries(r.lines).filter(([, v]) => v.content >= top - 1)) };
}
/** Follow every line and figure of `session` from before it opens until `ms` after. */
async function followOpen(m, session, ms = 4000) {
  await m.eval(`(${watchArrivals.toString()})()`);
  const P = await openChat(m, session);
  await sleep(ms);
  const r = await m.eval(`(() => { window.arrivals.done = true; return window.arrivals; })()`);
  return { r, P };
}

async function frameHolds() {
  console.log('— frames decided once (history, phone)');
  await mock('/__mock/reset');
  await mock('/__mock/mosaics/reset');
  const m = await device();
  await m.viewport(412, 915, true, 2.625);
  await signIn(m, 'Phone frames');
  await m.theme('dark');
  await m.eval(`Promise.all([document.fonts.ready, __mod('components/board/BoardCards.tsx'), __mod('components/board/InlineVisual.tsx')]).then(() => true)`);

  // A placed board whose own height is not the default, prose below it. Its first showing takes
  // the chart's height once, as nobody has touched the chat yet, and remembers it: the next one
  // has it from the start and nothing moves.
  const chart = await mock('/__mock/visual-chat', { study: true, title: 'E-readers compared', kind: 'compare', answer: placed });
  // What the answer is made of, frame by frame, while it opens (printed if a line moves).
  await m.eval(`(() => { const out = window.trace = []; const t0 = performance.now(); let last = '';
    (function f() { const a = [...document.querySelectorAll('.pane.focused .md-answer')].find(x => x.textContent.includes(${JSON.stringify(under.slice(0, 30))}));
      if (a) { const row = [...a.children].map(c => c.className.split(' ')[0] + ':' + Math.round(c.getBoundingClientRect().height * 10) / 10 + ':' + getComputedStyle(c).marginTop + '/' + getComputedStyle(c).marginBottom).join(' | ')
        + ' || item ' + Math.round(a.closest('.item')?.getBoundingClientRect().top ?? 0) + ' ans ' + Math.round(a.getBoundingClientRect().top);
        if (row !== last) { out.push(Math.round(performance.now() - t0) + 'ms ' + row); last = row; } }
      if (performance.now() - t0 < 4000) requestAnimationFrame(f); })(); return true; })()`);
  const first = await followOpen(m, chart.session.id);
  const trace = await m.eval('window.trace');
  const f1 = fromFigures(first.r, (k) => k.startsWith('placed:'));
  const fig1 = Object.values(f1.figures)[0];
  // The board's empty tool row must not leave a gap above the opening paragraph.
  check(worst(Object.fromEntries(Object.entries(first.r.lines).filter(([k]) => k.startsWith('P:' + opening.slice(0, 14)))), 'dContent') <= 1, 'history, first showing: the paragraph above the chart stays put', moved(first.r));
  const inside = new Set(trace.map((t) => t.replace(/^\d+ms /, '').split(' || ')[0]));
  check(!!fig1 && trace.length >= 1 && inside.size <= 2,
    'history, first showing: the chart takes its own height once, and nothing else in its answer changes size', { fig1, trace });
  const between = await mock('/__mock/visual-chat', { count: 0, more: [['Something else entirely.', 'A chat without figures, opened in between.']] });
  await openChat(m, between.session.id);
  await sleep(600);
  const a = await followOpen(m, chart.session.id);
  // Lines above the figure are the transcript's (its turn head); this checks the figure and what follows it.
  const af = fromFigures(a.r, (k) => k.startsWith('placed:'));
  const fig = Object.values(af.figures)[0];
  const seen = Object.keys(af.lines);
  check(!!fig && !!fig1 && seen.some((k) => k.startsWith('P:' + under.slice(0, 14))) && seen.some((k) => k.startsWith('P:' + closing.slice(0, 14))),
    'history, next showing: the chart\'s frame has its own remembered height, and the prose under it is followed', { fig, fig1, seen });
  check(worst(af.lines, 'dContent') <= 1 && worst(af.figures, 'dContent') <= 1 && worst(af.figures, 'dh') <= 1,
    'history: the chart keeps the height it first showed with and the prose under it never moves', moved(af));

  // The same frame after a resize that breaks the fit: the page is laid out for the new column, once.
  const fits = await mock('/__mock/visual-chat', { study: true, title: 'Lamps by room', html: wide, answer: placed });
  const F = await openChat(m, fits.session.id);
  const fsel = `[data-pane-id="${F}"] .md-answer .ivis`;
  const ok = await waitFor(() => m.eval(`document.querySelector('${fsel} .ivis-frame-box.ready') ? true : null`), 10000);
  const geo = () => m.eval(`(() => {
    const f = document.querySelector('${fsel}'), b = f.querySelector('.ivis-body');
    const p = [...document.querySelectorAll('[data-pane-id="${F}"] .md-answer p')].find(x => x.textContent.startsWith(${JSON.stringify(under.slice(0, 20))}));
    return { body: b.getBoundingClientRect().height, gap: p.getBoundingClientRect().top - f.getBoundingClientRect().bottom,
      ready: !!f.querySelector('.ivis-frame-box.ready'), wide: b.scrollWidth > b.clientWidth, note: f.querySelector('.ivis-line')?.textContent ?? null };
  })()`);
  const before = await geo();
  check(!!ok && before.body > 40, 'a page that fits the phone column is drawn there', before);
  await m.eval(`(() => { const b = document.querySelector('${fsel} .ivis-body'); const out = window.__heights = []; const t0 = performance.now();
    (function s() { out.push(b.getBoundingClientRect().height); if (performance.now() - t0 < 2500) requestAnimationFrame(s); })(); return true; })()`);
  await m.viewport(344, 882, true, 2.625);
  await sleep(2800);
  const heights = await m.eval('window.__heights');
  const after = await geo();
  const steps = heights.filter((h, i) => i && Math.abs(h - heights[i - 1]) > 1).length;
  check(heights.length > 20 && steps <= 1 && Math.abs(after.gap - before.gap) <= 1,
    'after a resize that breaks its fit the frame settles at most once and the paragraph under it keeps its distance', { before, after, steps });
  check(after.ready && !after.wide && !after.note, '…and the page is still drawn, all of it, without a word', after);
  await m.shot(path.join(OUT, 'resize-wide-cover.png'));
  await m.viewport(412, 915, true, 2.625);
  // This chat is laid out anew before the next one replaces it.
  await sleep(1500);

  // Tool rows from history: a chart and a picture, the answer's closing line after each.
  const rows = await mock('/__mock/visual-chat', { count: 2, kinds: ['compare', 'picture'] });
  const b = await followOpen(m, rows.session.id, 4500);
  // The chat shown before stays sampled until this one replaces it: count this chat's rows only.
  const bf = fromFigures(b.r, (k) => k.startsWith('call_v'));
  check(Object.keys(bf.figures).length === 2 && Object.keys(bf.lines).some((k) => k.startsWith('P:Tap it to see it')),
    'history: a chart row, a late picture row and the lines after them are followed', { rows: Object.keys(bf.figures), lines: Object.keys(bf.lines) });
  // Nobody has touched the chat: each row takes its own height, and the chat stays at its end.
  const whole = await m.eval(`(() => { const t = document.querySelector('[data-pane-id="${b.P}"] .transcript'); return { more: t.querySelectorAll('.ivis-more').length, end: Math.round(t.scrollHeight - t.clientHeight - t.scrollTop) || 0 }; })()`);
  check(whole.more === 0 && whole.end <= 2, 'history: both rows are whole, with nothing to open, and the chat is at its end', { whole, moved: moved(bf) });
  // An animated drawing: the page's size report must not rescan it many times a second.
  const anim = await mock('/__mock/visual-chat', { count: 1, kinds: ['pulse'] });
  const A = await openChat(m, anim.session.id);
  const drawn = await waitFor(async () => { const v = await lastVisual(m, A); return v?.ready ? v : null; }, 10000);
  const inner = drawn ? await frameSession(m, drawn.board) : null;
  await inner?.eval(`(() => { window.__scans = 0; const make = Document.prototype.createRange; Document.prototype.createRange = function () { window.__scans++; return make.call(this); }; return true; })()`);
  await sleep(3000);
  const scans = await inner?.eval('window.__scans');
  await inner?.detach();
  check(!!drawn && typeof scans === 'number' && scans <= 6, 'an animated drawing is not rescanned many times a second (scans in 3 s)', { scans, ready: !!drawn });
  console.log('frames errors:', m.errors);
  check(!m.errors.length, 'no page errors (frames)');
  await m.close();
}

// ── a page picture: its frame is decided when the result first shows ───────
const connection = `(() => { const heard = []; window.__net = { saveData: false, type: 'wifi', addEventListener: (_t, f) => heard.push(f) };
  window.__setMetered = (on) => { window.__net.saveData = on; heard.forEach((f) => f()); };
  Object.defineProperty(Navigator.prototype, 'connection', { configurable: true, get: () => window.__net }); })()`;

async function pageFrames(probe) {
  console.log('— a page picture keeps its frame (phone)');
  await mock('/__mock/reset');
  await mock('/__mock/mosaics/reset');
  const m = await device();
  await m.send('Page.addScriptToEvaluateOnNewDocument', { source: connection });
  await m.viewport(412, 915, true, 2.625);
  await signIn(m, 'Phone page frames');
  await m.theme('dark');
  const frameOf = async (P) => (await webState(m, P))[0];
  const followed = async (P, chat, before) => {
    await m.eval(`(() => { const out = window.__frames = []; const stop = () => out.done;
      (function s() { const v = document.querySelector('[data-pane-id="${P}"] .inline-web'); if (v) { const shot = v.querySelector('.inline-web-shot');
        out.push({ shot: shot ? shot.getBoundingClientRect().height : null, card: v.getBoundingClientRect().height }); }
        if (!stop()) requestAnimationFrame(s); })(); return true; })()`);
    await before?.();
    await idle(probe, chat, 20000);
    await sleep(2500);
    return m.eval(`(() => { window.__frames.done = true; const f = window.__frames.filter(x => x.shot !== null || x.card > 0);
      const first = f.findIndex(x => x.shot !== null); const kept = first < 0 ? [] : f.slice(first);
      return { n: kept.length, shots: [...new Set(kept.map(x => x.shot === null ? null : Math.round(x.shot)))], cards: [...new Set(kept.map(x => Math.round(x.card)))] }; })()`);
  };

  // The request fails (a dropped connection): the frame stays, with the small picture in it.
  await mock('/__mock/page-preview?delay=700&fail=20');
  const failed = (await probe.rpc('create_session', {})).result;
  const A = await openChat(m, failed.id);
  const fa = await followed(A, failed.id, () => probe.rpc('send', { session_id: failed.id, content: [{ type: 'text', text: 'show me example.com' }] }));
  const fs = await m.eval(`(() => { const v = document.querySelector('[data-pane-id="${A}"] .inline-web'), img = v?.querySelector('.inline-web-shot img');
    return { small: !!img && img.complete && img.naturalWidth > 0 && img.naturalWidth <= 240, text: v?.innerText.trim() ?? '' }; })()`);
  check(fa.n > 10 && fa.shots.length === 1 && fa.shots[0] > 150 && fa.cards.length === 1, 'a failed page picture keeps the frame it first showed with', fa);
  check(fs.small && !/error|dropped|failed/i.test(fs.text), '…with the small picture inside it and no error text', fs);
  await m.shot(path.join(OUT, 'page-preview-failed-phone.png'));

  // The metered flag arrives while the request is pending: the frame stays.
  await mock('/__mock/page-preview?delay=1500');
  const flip = (await probe.rpc('create_session', {})).result;
  const B = await openChat(m, flip.id);
  const fb = await followed(B, flip.id, async () => {
    await probe.rpc('send', { session_id: flip.id, content: [{ type: 'text', text: 'show me example.com' }] });
    await waitFor(async () => (await frameOf(B))?.state === 'waiting', 12000);
    await m.eval('window.__setMetered(true)');
  });
  check(fb.n > 10 && fb.shots.length === 1 && fb.shots[0] > 150 && fb.cards.length === 1, 'a metered flag arriving mid-request leaves the frame as it was', fb);
  await m.eval('window.__setMetered(false)');

  // The result names another picture while the card lives: the new one is fetched and shown.
  await mock('/__mock/page-preview?delay=0');
  const swap = (await probe.rpc('create_session', {})).result;
  const S = await openChat(m, swap.id);
  for (const text of ['show me example.com', 'show me trails.example.com']) {
    await probe.rpc('send', { session_id: swap.id, content: [{ type: 'text', text }] });
    await idle(probe, swap.id, 20000);
  }
  const both = await waitFor(async () => { const v = await webState(m, S); return v.length === 2 && v.every((x) => x.loaded) ? v : null; }, 8000);
  const srcs = () => m.eval(`[...document.querySelectorAll('[data-pane-id="${S}"] .inline-web-shot img')].map(i => i.src.length + ':' + i.src.slice(400, 480))`);
  const was = await srcs();
  await m.eval(`__mod('lib/store.ts').then(m => {
    const s = m.state.sessions[${JSON.stringify(swap.id)}];
    const shows = Object.entries(s.results).filter(([, r]) => r.details?.preview).map(([id, r]) => [id, r.details]);
    m.setState('sessions', ${JSON.stringify(swap.id)}, 'results', shows[0][0], 'details', { ...shows[0][1], preview: shows[1][1].preview });
    return true;
  })`);
  const now = await waitFor(async () => { const v = await srcs(); return v.length === 2 && v[0] === v[1] ? v : null; }, 5000);
  check(!!both && was[0] !== was[1] && !!now, 'a result that names another picture shows that picture, not the old one', { was, now });
  console.log('page frames errors:', m.errors);
  check(!m.errors.length, 'no page errors (page frames)');
  await m.close();
}

// ── what arrives in a running answer moves nothing already there ───────────
// Every line (question, paragraphs, list items) is followed from first sight:
// relative to the chat's content it stays within 1 px. Lines above a figure,
// and the figure itself, also stay put on screen from the figure's arrival on
// (the footer leaving and the answer starting included). A figure's frame keeps
// the height it first showed with. Rows still sliding in are skipped. Samples are
// taken where a frame can be painted (each animation frame and a 5 ms timer), not
// in mutation callbacks: between two DOM changes of one task the opening line can
// sit below a placed board's box for a moment that is never drawn.
function watchArrivals() {
  const out = window.arrivals = { lines: {}, figures: {}, samples: 0, done: false, idleAt: 0 };
  const visible = (e) => e.checkVisibility({ visibilityProperty: true });
  function sample() {
    const content = document.querySelector('.pane.focused .transcript-inner');
    if (!content) return;
    out.samples++;
    const top = content.getBoundingClientRect().top;
    const moving = document.getAnimations().filter((a) => a.playState === 'running' && a.effect?.target instanceof Element && a.effect.getKeyframes().some((k) => 'transform' in k || 'translate' in k)).map((a) => a.effect.target);
    const still = (el) => !moving.some((t) => t.contains(el));
    // (A board that waits for the answer to place it is there, unseen.)
    const figs = [...content.querySelectorAll('.inline-web, .ivis, .answer-visual')].filter((e) => e.checkVisibility({ visibilityProperty: true, opacityProperty: true }));
    let figTop = Infinity;
    for (const f of figs) {
      const r = f.getBoundingClientRect();
      const frame = f.querySelector('.inline-web-shot, .ivis-body') ?? f;
      const h = frame.getBoundingClientRect().height;
      if (!r.height || !still(f)) continue;
      const key = f.dataset.webBoard ?? f.dataset.visualCall ?? f.className.split(' ')[0];
      const t = out.figures[key] ??= { kind: f.className.split(' ')[0], height: h, content: r.top - top, screen: r.top, dh: 0, dContent: 0, dScreen: 0 };
      if (frame.querySelector('.ivis-frame-box.ready') && !t.measured) {
        t.measured = h;
        t.movedAfterText = t.followed && Math.abs(h - t.height) > 1;
      }
      if (f.closest('.answer-placed')?.nextElementSibling) t.followed = true;
      t.dh = Math.max(t.dh, Math.abs(h - (t.measured ?? t.height)));
      t.dContent = Math.max(t.dContent, Math.abs(r.top - top - t.content));
      t.dScreen = Math.max(t.dScreen, Math.abs(r.top - t.screen));
      figTop = Math.min(figTop, r.top);
    }
    for (const el of content.querySelectorAll('.msg-user, .md-answer p, .md-answer li')) {
      const text = el.textContent.trim();
      // A paragraph still writing its first words has no stable name yet.
      if (!visible(el) || !still(el) || (text.length < 16 && !el.matches('.msg-user'))) continue;
      const r = el.getBoundingClientRect();
      if (!r.height) continue;
      const key = `${el.tagName}:${text.slice(0, 16)}`;
      const t = out.lines[key] ??= { content: r.top - top, dContent: 0, screen: null, dScreen: 0 };
      t.dContent = Math.max(t.dContent, Math.abs(r.top - top - t.content));
      // From the first figure on, lines above it keep their place on screen.
      if (figTop !== Infinity && r.top < figTop) t.screen ??= r.top;
      if (t.screen != null) t.dScreen = Math.max(t.dScreen, Math.abs(r.top - t.screen));
    }
  }
  const timer = setInterval(sample, 5);
  (function frame() { if (!out.done) { sample(); requestAnimationFrame(frame); } else clearInterval(timer); })();
}

/** Send `text` in a fresh chat on a phone and follow every arrival through a second after idle. */
async function arrivalsOf(m, probe, text) {
  const chat = (await probe.rpc('create_session', {})).result;
  const P = await openChat(m, chat.id);
  await m.eval(`new Promise(r => setTimeout(() => requestIdleCallback(() => r(true)), 600))`);
  await m.eval(`(${watchArrivals.toString()})()`);
  await probe.rpc('send', { session_id: chat.id, content: [{ type: 'text', text }] });
  await idle(probe, chat.id, 30000);
  await sleep(1200);
  const r = await m.eval(`(() => { window.arrivals.done = true; return window.arrivals; })()`);
  return { r, P, chat };
}
const worst = (o, k) => Math.max(0, ...Object.values(o).map((v) => v[k] ?? 0));

async function arrivals(probe) {
  for (const [label, w, h, dpr] of [['phone', 412, 915, 2.625], ['desktop', 1440, 900, 1]]) {
    console.log(`— arrivals on ${label}: nothing above moves`);
    await mock('/__mock/reset');
    await mock('/__mock/mosaics/reset');
    // A slow picture: the frame shows before its bytes, and must not change.
    await mock('/__mock/page-preview?delay=900');
    const m = await device();
    await m.viewport(w, h, w < 600, dpr);
    await signIn(m, `Arrivals ${label}`);
    await m.theme('dark');
    await m.eval(`Promise.all([document.fonts.ready, __mod('components/board/BoardCards.tsx'), __mod('components/board/InlineVisual.tsx'), __mod('components/chat/AnswerVisual.tsx'), __mod('components/chat/LiveNotes.tsx')]).then(() => true)`);
    for (const [scene, text, kind] of [
      ['a page result', 'show me trails.example.com', 'inline-web'],
      ['a board', 'Draw a dashboard of my server', 'ivis'],
      ['an overwide board', 'Draw the broken visual', 'ivis'],
      ['a chart', 'plot the build times of the last five runs', 'answer-visual'],
    ]) {
      const { r } = await arrivalsOf(m, probe, text);
      const figs = Object.values(r.figures);
      const lines = Object.keys(r.lines).length;
      check(figs.some((f) => f.kind === kind) && lines >= 2 && r.samples > 50, `${label}: ${scene} arrives and is followed`, { figs: figs.map((f) => f.kind), lines, samples: r.samples });
      check(worst(r.lines, 'dContent') <= 1 && worst(r.figures, 'dContent') <= 1, `${label}: ${scene}: no line or figure moved more than 1 px in the content`, { lines: r.lines, figures: r.figures });
      check(worst(r.lines, 'dScreen') <= 1 && worst(r.figures, 'dScreen') <= 1, `${label}: ${scene}: what is above it stays put on screen as it lands and the answer starts`, { lines: r.lines, figures: r.figures });
      if (kind === 'ivis') {
        // A partially streamed id can create an earlier sample without a page.
        const board = figs.find(f => f.kind === kind && f.measured);
        // 760 px wide: on the phone it is drawn smaller, whole, and takes that much less height.
        const [low, high] = label === 'phone' ? [48, 80] : [100, 160];
        const fits = scene === 'a board' ? board?.measured > 320 : board?.measured > low && board.measured < high;
        check(fits && worst(r.figures, 'dh') <= 1 && !board.movedAfterText,
          `${label}: ${scene} takes its measured height once, never after a line below it`, r.figures);
      } else {
        check(worst(r.figures, 'dh') <= 1, `${label}: ${scene}: its frame keeps the height it first showed with`, r.figures);
      }
    }
    console.log(`${label} errors:`, m.errors);
    check(!m.errors.length, `no page errors (arrivals ${label})`);
    await m.close();
  }
}

// ── a page the agent showed: its large picture, inside the answer ─────────
const previewCalls = async () => (await (await fetch(`${MOCK}/__mock/page-preview`)).json()).calls;
const webState = (p, pane) => p.eval(`(() => [...document.querySelectorAll('[data-pane-id="${pane}"] .inline-web')].map(v => {
  const shot = v.querySelector('.inline-web-shot'), img = shot?.querySelector('img'), thumb = v.querySelector('.inline-web-thumb img');
  return { state: v.dataset.preview ?? null, frameH: shot ? shot.getBoundingClientRect().height : null, w: v.getBoundingClientRect().width,
    loaded: !!img && img.complete && img.naturalWidth >= 1000, thumb: !!thumb && thumb.complete && thumb.naturalWidth > 0 && thumb.naturalWidth <= 240,
    thumbButton: !!v.querySelector('button.inline-web-thumb'), text: v.innerText.trim(), live: !!document.querySelector('[data-pane-id="${pane}"] .web-view') };
}))()`);

async function shownPages(probe) {
  console.log('— a shown page: its large picture in the answer');
  await mock('/__mock/reset');
  await mock('/__mock/mosaics/reset');
  await mock('/__mock/page-preview?delay=1500');
  const p = await device();
  await p.viewport(412, 915, true, 2.625);
  await signIn(p, 'Phone pages');
  await p.theme('dark');
  const chat = (await probe.rpc('create_session', {})).result;
  const P = await openChat(p, chat.id);
  await probe.rpc('send', { session_id: chat.id, content: [{ type: 'text', text: 'show me example.com' }] });
  const early = await waitFor(async () => { const [v] = await webState(p, P); return v?.state === 'waiting' ? v : null; }, 12000);
  check(!!early && early.frameH > 150, 'the frame takes the picture\'s shape before its bytes arrive', early);
  const landed = await waitFor(async () => { const [v] = await webState(p, P); return v?.loaded ? v : null; }, 8000);
  check(!!landed && landed.state === 'shown' && !landed.live, '…then the picture fills it, with no live browser', landed);
  check(!!early && !!landed && Math.abs(landed.frameH - early.frameH) <= 0.5, '…and the frame keeps its height when it lands', { before: early?.frameH, after: landed?.frameH });
  const ratio = await p.eval(`(() => { const s = document.querySelector('[data-pane-id="${P}"] .inline-web-shot').getBoundingClientRect(); return s.width / s.height; })()`);
  check(Math.abs(ratio - 1440 / 810) < 0.02, 'the frame has the shape of the server\'s picture', ratio);
  await idle(probe, chat.id);
  // Draw it again: another theme, far away and back.
  await p.theme('light');
  await sleep(300);
  await p.theme('dark');
  await p.eval(`document.querySelector('[data-pane-id="${P}"] .transcript').scrollTop = 0`);
  await sleep(400);
  await p.eval(`document.querySelector('[data-pane-id="${P}"] .transcript').scrollTop = 1e9`);
  await sleep(400);
  const calls = await previewCalls();
  check(calls.length === 1 && calls[0].session_id === chat.id, 'the picture is fetched once, with this chat', calls);
  await p.shot(path.join(OUT, 'page-preview-phone.png'));
  // Entering it is still the live page, in this chat, and Back returns to the result.
  const open = await p.box(`[data-pane-id="${P}"] .inline-web-open`);
  if (open) await p.tap(open.cx, open.cy);
  const live = await waitFor(() => p.eval(`!!document.querySelector('[data-pane-id="${P}"] .inline-full .wv-canvas.shown')`), 8000);
  check(!!live && (await tilesOfKind(p, 'whiteboard')) === 0, 'a tap on the picture opens the live page in this chat, no tile', live);
  await p.click(`[data-pane-id="${P}"] .inline-full .reader-back`).catch(() => {});
  const back = await waitFor(() => p.eval(`!document.querySelector('[data-pane-id="${P}"] .inline-full') && document.activeElement?.matches('[data-pane-id="${P}"] .inline-web-open')`), 5000);
  check(!!back && (await previewCalls()).length === 1, '…Back returns to the result with focus on it, and the picture is not fetched again', back);

  console.log('— an older server: no preview');
  await mock('/__mock/page-preview?omit=1');
  const old = (await probe.rpc('create_session', {})).result;
  const O = await openChat(p, old.id);
  await probe.rpc('send', { session_id: old.id, content: [{ type: 'text', text: 'show me example.com' }] });
  await idle(probe, old.id);
  const plain = await waitFor(async () => { const [v] = await webState(p, O); return v?.thumb ? v : null; }, 8000);
  check(!!plain && plain.frameH === null && !plain.thumbButton && /Open page/.test(plain.text), 'without a preview it is the line with the small picture, as before', plain);
  check((await previewCalls()).length === 1, '…and nothing is asked', await previewCalls());

  console.log('— the picture is gone');
  await mock('/__mock/page-preview?missing=1');
  const gone = (await probe.rpc('create_session', {})).result;
  const G = await openChat(p, gone.id);
  await probe.rpc('send', { session_id: gone.id, content: [{ type: 'text', text: 'show me example.com' }] });
  await idle(probe, gone.id);
  // The frame was decided when the result showed, before the request failed: it stays, the small picture inside it.
  const missing = await waitFor(async () => { const [v] = await webState(p, G); return v?.state === 'stand-in' ? v : null; }, 8000);
  const inner = await p.eval(`(() => { const img = document.querySelector('[data-pane-id="${G}"] .inline-web-shot img'); return !!img && img.complete && img.naturalWidth > 0 && img.naturalWidth <= 240; })()`);
  check(!!missing && missing.frameH > 150 && inner && !missing.thumbButton && /example\.com/.test(missing.text) && !/error|not found|no longer/i.test(missing.text), 'a picture the server no longer has (a deleted chat, a fork\'s copy) leaves the frame with the small picture in it, no error', { missing, inner });
  await sleep(1500);
  check((await previewCalls()).filter((c) => c.session_id === gone.id).length === 1, '…asked once, no retry loop', await previewCalls());
  await p.shot(path.join(OUT, 'page-preview-missing-phone.png'));
  console.log('phone errors:', p.errors);
  check(!p.errors.length, 'no page errors (shown pages)');
  await p.close();

  console.log('— a metered connection');
  await mock('/__mock/page-preview?delay=300');
  const mt = await device();
  await mt.send('Page.addScriptToEvaluateOnNewDocument', { source: `Object.defineProperty(Navigator.prototype, 'connection', { configurable: true, get: () => ({ saveData: true, type: 'wifi', addEventListener() {} }) });` });
  await mt.viewport(412, 915, true, 2.625);
  await signIn(mt, 'Phone on data');
  await mt.theme('dark');
  const data = (await probe.rpc('create_session', {})).result;
  const D = await openChat(mt, data.id);
  await probe.rpc('send', { session_id: data.id, content: [{ type: 'text', text: 'show me example.com' }] });
  await idle(probe, data.id);
  const small = await waitFor(async () => { const [v] = await webState(mt, D); return v?.state === 'small' && v.thumb ? v : null; }, 8000);
  await sleep(800);
  const asked = (await previewCalls()).filter((c) => c.session_id === data.id).length;
  check(!!small && small.thumbButton && small.frameH === null && asked === 0, 'on a metered link it is the line with the small picture, and nothing is fetched', { small, asked });
  await mt.shot(path.join(OUT, 'page-preview-metered-phone.png'));
  const tb = await mt.box(`[data-pane-id="${D}"] button.inline-web-thumb`);
  check(!!tb && tb.w >= 44 && tb.h >= 44, '…its picture is big enough to tap', tb);
  if (tb) await mt.tap(tb.cx, tb.cy);
  const grown = await waitFor(async () => { const [v] = await webState(mt, D); return v?.loaded ? v : null; }, 6000);
  const focus = await mt.eval(`document.activeElement?.matches('[data-pane-id="${D}"] .inline-web-open')`);
  check(!!grown && !grown.live && (await previewCalls()).filter((c) => c.session_id === data.id).length === 1, 'a tap on it brings the large picture in place, fetched then', grown);
  check(focus, '…and focus stays on the result', focus);
  console.log('metered errors:', mt.errors);
  check(!mt.errors.length, 'no page errors (metered)');
  await mt.close();
}
