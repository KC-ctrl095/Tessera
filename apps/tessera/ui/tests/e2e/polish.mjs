// Small things all over the app. Wide tables scroll sideways on a phone; text and primary buttons
// keep 4.5:1 in both themes and every accent; a tooltip at the screen's edge stays on one line; a message sent
// while offline says so (and the phone keeps its header); Settings → Web & voice uses separate search and voice
// saves (the voice action appears only when changed); the pairing step lines up; search hits and note previews are plain words with the match in
// bold; a scheduled task is set in plain words (the cron expression sits under Custom); the freedom control is
// whole on a phone; the tab badge stays off its icon; a phone's header says when a chat waits for approval; a
// board question keeps its width in a narrow tile. Synthetic data only; desktop, folded and unfolded phone.
import { SHOTS, check, choose, chosen, device, fillForm, finish, formFields, mock, optionsPage, run, signIn, sleep, written, wsClient } from "./cdp.mjs";

const SHAPES = { desktop: [1440, 900, false, 1], phone: [344, 882, true, 2], fold: [884, 1104, true, 1.5] };
const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => { ${js} })`);
const ui = (p, js) => p.eval(`__mod('lib/ui.ts').then(m => { ${js} })`);
const openChat = async (p, id) => {
  await ws(p, `m.openSession(${JSON.stringify(id)}, { pane: m.workspace.focused() })`);
  await sleep(900);
};
const field = (p, sel, value) => p.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value').set.call(e, ${JSON.stringify(value)}); e.dispatchEvent(new Event('input', { bubbles: true })); })()`);
const pick = (p, sel, value) => p.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.value = ${JSON.stringify(value)}; if (e.value !== ${JSON.stringify(value)}) throw Error('no such choice'); e.dispatchEvent(new Event('change', { bubbles: true })); })()`);
const say = async (p, text) => {
  await p.eval(`document.querySelector('.pane.focused .composer textarea').focus()`);
  await p.type(text);
  await sleep(150);
  await p.click(".pane.focused .composer .send-btn:not(.stop)");
  await sleep(300);
};
const net = (p, offline) => p.send("Network.emulateNetworkConditions", { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });

/** WCAG contrast of every visible text node against its real background; what is below 4.5 (3 for large text). */
const contrastScan = (p) =>
  p.eval(`(() => {
    const parse = (s) => { const m = s.match(/rgba?\\(([^)]+)\\)/); if (!m) return null; const a = m[1].split(',').map(parseFloat); return { r: a[0], g: a[1], b: a[2], a: a.length > 3 ? a[3] : 1 }; };
    const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
    const over = (t, b) => ({ r: t.r * t.a + b.r * (1 - t.a), g: t.g * t.a + b.g * (1 - t.a), b: t.b * t.a + b.b * (1 - t.a), a: 1 });
    const bgOf = (el) => { const st = []; for (let a = el; a; a = a.parentElement) { const c = parse(getComputedStyle(a).backgroundColor); if (c && c.a > 0) { st.push(c); if (c.a >= 0.99) break; } } let acc = parse(getComputedStyle(document.documentElement).backgroundColor) || { r: 255, g: 255, b: 255, a: 1 }; for (let i = st.length - 1; i >= 0; i--) acc = over(st[i], acc); return acc; };
    const out = [];
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const seen = new Set();
    while (w.nextNode()) {
      const n = w.currentNode, t = n.textContent.trim();
      if (t.length < 2 || /^[\\u2190-\\u2bff\\u{1f300}-\\u{1faff}]+$/u.test(t)) continue;
      const el = n.parentElement;
      if (!el || seen.has(el)) continue;
      seen.add(el);
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
      let hidden = false;
      for (let a = el; a && a !== document.body; a = a.parentElement) { const cs = getComputedStyle(a); if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) < 0.05) { hidden = true; break; } }
      if (hidden) continue;
      const cs = getComputedStyle(el), fg = parse(cs.color);
      if (!fg) continue;
      let op = 1;
      for (let a = el; a && a !== document.body; a = a.parentElement) op *= Number(getComputedStyle(a).opacity);
      const bg = bgOf(el), f2 = over({ ...fg, a: fg.a * op }, bg);
      const L1 = lum(f2), L2 = lum(bg), ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
      const px = parseFloat(cs.fontSize), large = px >= 24 || (px >= 18.66 && parseInt(cs.fontWeight) >= 700);
      if (ratio < (large ? 3 : 4.5)) out.push({ ratio: Math.round(ratio * 100) / 100, text: t.slice(0, 28), cls: String(el.className).slice(0, 40) });
    }
    return out.sort((a, b) => a.ratio - b.ratio).slice(0, 8);
  })()`);

const TABLE_MD =
  "| a | b | c | d | e | f | g | h | i | j |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 |\n| one | two | three | four | five | six | seven | eight | nine | ten |";

// A fresh connection for each request: the mock's reset closes the open ones.
const rpc = async (method, params) => {
  const c = await wsClient("polish");
  try {
    const r = await c.rpc(method, params);
    if (r.error) throw new Error(`${method}: ${r.error.message}`);
    return r.result;
  } finally {
    c.close();
  }
};

run(async () => {
  for (const [shape, [w, h, mobile, dpr]] of Object.entries(SHAPES)) {
    for (const theme of ["light", "dark"]) {
      if (process.env.ONLY && !`${shape} ${theme}`.includes(process.env.ONLY)) continue;
      const tag = `${shape} ${theme}`;
      console.log(`— ${tag}`);
      await mock("/__mock/reset");
      await mock("/__mock/mosaics/reset");
      const p = await device();
      await p.viewport(w, h, mobile, dpr);
      await signIn(p, `Polish ${tag}`);
      await p.theme(theme);
      await sleep(300);

      // ── new chat offers one set of choices, never tips plus another chip row: a phone its last chats ──
      const choices = () => p.eval(`[['last chats', '.recent-row'], ['suggestions', '.hero-tips'], ['quick picks', '.quick-picks']].filter(([, s]) => document.querySelector('.pane.focused ' + s)?.getClientRects().length).map(([n]) => n).join()`);
      const tips = (on) => p.eval(`__mod('lib/prefs.ts').then(m => m.setPrefs('tips', ${on}))`);
      await tips(true);
      await ws(p, `m.newChat()`);
      await sleep(300);
      const first = await choices();
      check(first === (shape === "phone" ? "last chats" : "suggestions"), `${tag}: a new chat has ${shape === "phone" ? "the last chats" : "suggestions"}, without a second set of chips`, first);
      await p.shot(`${SHOTS}/polish-${shape}-${theme}-home.png`);
      if (shape === "phone") await tips(false);
      else await p.click('.pane.focused .tips-x');
      const then = await choices();
      check(then === (shape === "phone" ? "last chats" : "quick picks"), `${tag}: hiding suggestions ${shape === "phone" ? "changes nothing there" : "makes room for quick picks instead"}`, then);

      // ── contrast: the first screen, a chat, and the accents' button ink ──────────────────────────
      await openChat(p, "ses_8c1f2a9d4e70");
      const corners = await p.eval(`['.composer', '.msg-user .bubble'].map(sel => getComputedStyle(document.querySelector('.pane.focused ' + sel)).borderRadius)`);
      check(corners[0] === '4px' && corners[1] === '4px', `${tag}: the message box and one's own message have the same corners all round`, corners);
      if (mobile) await ui(p, `m.setDrawerOpen(true)`);
      await sleep(500);
      const low = await contrastScan(p);
      check(low.every((x) => /^[^\w]*$/.test(x.text)), `${tag}: no text on the first screen or in the chat is below 4.5:1`, low);
      if (mobile) await ui(p, `m.setDrawerOpen(false)`);
      const inks = await p.eval(`(async () => {
        const pr = await __mod('lib/prefs.ts');
        const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
        const L = (c) => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
        const rgb = (s) => (s.match(/\\d+(\\.\\d+)?/g) || []).slice(0, 3).map(Number);
        const hex = (s) => { s = s.replace('#', ''); return [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16)); };
        const out = {};
        for (const m of pr.MATERIALS) {
          pr.setPrefs('accent', m.id);
          await new Promise((r) => setTimeout(r, 60));
          const cs = getComputedStyle(document.documentElement);
          const bg = rgb(cs.getPropertyValue('--accent')), fg = hex(cs.getPropertyValue('--accent-fg').trim());
          const a = L(bg), b = L(fg);
          out[m.id] = Math.round(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)) * 100) / 100;
        }
        pr.setPrefs('accent', 'smalti');
        return out;
      })()`);
      check(Object.values(inks).every((x) => x >= 4.5), `${tag}: the ink on every accent's button reads at 4.5:1 or better`, inks);

      // ── a wide table on a phone scrolls sideways, its words stay whole ───────────────────────────
      await openChat(p, "ses_e0b6d4a29c1f");
      await p.eval(`(async () => {
        const sm = await __mod('lib/mdstream.ts');
        const t = document.querySelector('.pane.focused .transcript');
        const host = [...t.querySelectorAll('.md')].pop();
        const clone = host.cloneNode(false); clone.id = 'polish-md';
        new sm.StreamRenderer(clone).update(${JSON.stringify(TABLE_MD)}, true);
        host.parentElement.appendChild(clone);
        clone.scrollIntoView({ block: 'center' });
      })()`);
      await sleep(400);
      const tbl = await p.eval(`(() => { const wrap = document.querySelector('#polish-md .table-wrap'); const td = [...wrap.querySelectorAll('td')].find((x) => x.textContent === 'seven'); const cs = getComputedStyle(td); return { wrap: wrap.clientWidth, scroll: wrap.scrollWidth, tdH: td.getBoundingClientRect().height, line: parseFloat(cs.lineHeight) || 20, pad: parseFloat(cs.paddingTop) * 2 }; })()`);
      check(tbl.tdH <= tbl.line + tbl.pad + 4, `${tag}: a table cell's word is not broken into letters`, tbl);
      if (w < 600) check(tbl.scroll > tbl.wrap, `${tag}: a table too wide for the phone scrolls sideways`, tbl);
      await p.eval(`document.getElementById('polish-md')?.remove()`);
      await p.eval(`(async () => {
        const sm = await __mod('lib/mdstream.ts');
        const host = [...document.querySelectorAll('.pane.focused .transcript .md')].pop();
        const clone = host.cloneNode(false); clone.id = 'polish-code';
        new sm.StreamRenderer(clone).update(${JSON.stringify('```js\n// Readable comment\nconst word = "hello";\n```')}, true);
        host.parentElement.appendChild(clone);
        clone.scrollIntoView({ block: 'center' });
      })()`);
      await p.waitFor(`document.querySelector('#polish-code .hljs-comment')`, 5000);
      const codeLow = await contrastScan(p);
      check(!codeLow.some(x => /hljs-comment|hljs-quote/.test(x.cls)), `${tag}: syntax-highlighted comments read at 4.5:1 or better`, codeLow);
      await p.shot(`${SHOTS}/polish-${shape}-${theme}-code.png`);
      await p.eval(`document.getElementById('polish-code')?.remove()`);

      // ── without a network: one word in the bar's own space, and the message waits in the chat ─────
      await openChat(p, "ses_8c1f2a9d4e70");
      await p.send("Network.enable");
      await net(p, true);
      // The socket outlives emulated "offline": the server drops it, and the app's first retry fails.
      for (let i = 0; i < 3 && !(await p.eval(`!!document.querySelector('.offline')`)); i++) {
        await fetch(process.env.MOCK + "/__mock/drop", { method: "POST" });
        await p.waitFor(`document.querySelector('.offline')`, 6000).catch(() => {});
      }
      await p.waitFor(`document.querySelector('.offline')`, 3000);
      const bar = await p.eval(`(() => { const e = document.querySelector('.offline'), b = e.getBoundingClientRect(), hd = document.querySelector('${w < 640 ? ".pane.focused .pane-head" : ".topbar"}').getBoundingClientRect(); return { top: b.top, bottom: b.bottom, text: e.textContent, head: [hd.top, hd.bottom], cut: e.scrollWidth > e.clientWidth + 1, all: document.querySelectorAll('.offline').length }; })()`);
      check(bar.text === "Offline" && !bar.cut && bar.all === 1, `${tag}: Offline is said once and is not cut`, bar);
      check(bar.top >= bar.head[0] && bar.bottom <= bar.head[1], `${tag}: it stands in the bar, over no text`, bar);
      await say(p, "please check the logs when you can");
      await p.waitFor(`/Waiting/.test(document.querySelector('.msg-user.pending .msg-state')?.textContent)`, 4000).catch(() => {});
      const waits = await p.eval(`(() => { const m = document.querySelector('.msg-user.pending'); return [m?.querySelector('.bubble-text').textContent, m?.querySelector('.msg-state')?.textContent, document.querySelector('.pane.focused .composer textarea').value]; })()`);
      check(waits.join("|") === "please check the logs when you can|Waiting for the network|", `${tag}: a message typed offline is in the chat and waits for the network`, waits);
      check(/^Message /.test(await p.eval(`document.querySelector('.pane.focused .composer textarea').placeholder`)), `${tag}: the message box is ready for the next one as always`);
      await p.shot(`${SHOTS}/polish-${shape}-${theme}-offline.png`);
      await net(p, false);
      const gone = `!document.querySelector('.msg-user.pending') && !document.querySelector('.offline')`;
      await p.waitFor(gone, 15000).catch(() => {});
      check(await p.eval(gone) && await p.eval(`[...document.querySelectorAll('.pane.focused .msg-user .bubble-text')].filter(b => b.textContent === 'please check the logs when you can').length === 1`), `${tag}: back online the word goes, and the message is there once`);
      await sleep(300);

      // ── the approval: a tile header names it, one tag only ───────────────────────────────────────
      await mock("/__mock/reset");
      await p.goto(process.env.APP, 1500);
      await p.waitFor(`document.querySelector('.workspace')`, 10000);
      await p.theme(theme);
      await say(p, "delete the old build artifacts and deploy");
      await p.waitFor(`document.querySelector('.pane.focused .approval')`, 15000);
      // The status follows the card in its own update: wait for it rather than a fixed pause.
      await p.waitFor(`document.querySelector('.pane.focused ${w < 640 ? ".need-card .need-title" : ".pane-head .sq-approval"}')`, 4000).catch(() => {});
      await sleep(200);
      const ap = await p.eval(`(() => { const s = document.querySelector('.pane.focused .pane-head .head-state'); const r = s?.getBoundingClientRect(); const row = [...document.querySelectorAll('.pane.focused .tool .badge-warn')].map((b) => b.textContent); return { pill: s ? getComputedStyle(s).display : 'none', text: s?.querySelector('.state-words').textContent ?? '', full: s?.title ?? '', sign: document.querySelectorAll('.pane.focused .pane-head .sq-approval').length, over: !!document.querySelector('.pane.focused .activity'), line: document.querySelector('.pane.focused .turn-fold.live .turn-fold-now')?.textContent, w: r ? Math.round(r.width) : 0, rowTags: row.length, headX: document.querySelector('.pane.focused .pane-head')?.getBoundingClientRect().right }; })()`);
      if (w < 640) check(ap.pill === "none" && !ap.sign && !ap.over && /^(\d+ actions?)?$/.test(ap.line), `${tag}: the narrow header leaves the title its room: the card says it, and neither the turn's line nor one over the message box repeats it`, ap);
      else check(ap.pill !== "none" && ap.sign === 1 && ap.text === "Run code from your project?" && ap.full === "Needs you: Run code from your project?", `${tag}: the header says the chat waits for the person, and for what`, ap);
      check(ap.rowTags === 0, `${tag}: the tool row doesn't repeat "needs approval" above the approval card`, ap);
      if (shape === "desktop") {
        // The open list has its sign in the row, the tab while another list is open.
        const own = await p.eval(`document.querySelectorAll('.sb-tabs .sb-tab[id$="-chats"] .sq-approval').length`);
        await p.click('.sidebar .sb-tab[id$="-bots"]');
        const bd = await p.eval(`(() => {
          const tab = document.querySelector('.sb-tabs .sb-tab[id$="-chats"]');
          const b = tab?.querySelector('.sb-tab-sign .sq-approval')?.getBoundingClientRect();
          const l = tab?.querySelector('.sb-tab-label')?.getBoundingClientRect();
          if (!b || !l) return null;
          return { fits: b.width > 0 && b.left >= l.right && b.right <= tab.getBoundingClientRect().right,
            busy: !!tab.querySelector('.sb-tab-busy')?.getClientRects().length };
        })()`);
        check(!own && bd?.fits && !bd.busy, `${tag}: its sign sits beside the tab name with no overlap or second marker, and only while another list is open`, { own, ...bd });
        await p.shot(`${SHOTS}/polish-${shape}-${theme}-badge.png`, { x: 0, y: 80, width: 280, height: 60 });
      }
      await p.close();
    }
  }

  // ── desktop only: the tooltip at the right edge, the board question in a narrow tile ─────────────
  for (const theme of ["light", "dark"]) {
    await mock("/__mock/reset");
    const p = await device();
    await p.viewport(1440, 900, false, 1);
    await signIn(p, "Polish desktop edge");
    await p.theme(theme);
    await openChat(p, "ses_8c1f2a9d4e70");
    // Any scroll hides a tooltip, by design. The opened chat may still be settling at its end
    // (late styles, fonts), so rest the pointer again if a scroll took the tooltip away.
    await p.eval(`(() => { window.__polishScrolls = 0; document.addEventListener('scroll', () => window.__polishScrolls++, true); })()`);
    const b = await p.box(".topbar .tb-new-more");
    let rests = 0;
    for (; rests < 4 && !(await p.eval(`!!document.querySelector('.tooltip')`)); rests++) {
      await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: b.cx - 60, y: b.cy + 200 });
      await sleep(120);
      await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: b.cx, y: b.cy });
      await p.waitFor(`document.querySelector('.tooltip')`, 1500).catch(() => {});
    }
    console.log(`${theme}: tooltip after ${rests} rest(s), ${await p.eval('window.__polishScrolls')} scroll event(s)`);
    const tip = await p.eval(`(() => { const t = document.querySelector('.tooltip'); if (!t) return null; const r = t.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right), vw: innerWidth }; })()`);
    check(!!tip && tip.h <= 40 && tip.w >= 100 && tip.right <= tip.vw, `${theme}: a tooltip at the right edge stays on one line inside the window`, tip);
    await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 500 });

    await say(p, "please sign the application");
    await p.waitFor(`document.querySelector('.chat-ask .ask .sig-pad')`, 15000);
    check(!await p.eval(`!!document.querySelector('.ask-pointer')`), `${theme}: the signature request starts in the chat`);
    // Exercise the manually opened board layout, not a click during the ask's entrance.
    await p.eval(`Promise.all([__mod('lib/store.ts'), __mod('lib/workspace.ts')]).then(([s, w]) => w.openBoard(Object.values(s.state.boards).find((b) => b.ask?.input.type === 'signature').id))`);
    await p.waitFor(`document.querySelector('.ask-pointer .need-title')`);
    await sleep(500);
    await p.eval(`(() => { const a = document.querySelector('.chat-ask'); if (a) a.style.width = '250px'; })()`);
    await sleep(200);
    const ask = await p.eval(`(() => { const t = document.querySelector('.ask-pointer .need-title'); if (!t) return null; const l = [...document.querySelectorAll('.ask-pointer .btn')].map((e) => e.getBoundingClientRect().width); return { w: Math.round(t.getBoundingClientRect().width), links: l.length }; })()`);
    check(!!ask && ask.w >= 120 && ask.links === 2, `${theme}: a board question in a narrow tile keeps room for its words, the two buttons below`, ask);
    await p.close();
  }

  // ── a docked ask leaves a short board readable, with both areas independently scrollable ───────
  for (const [shape, [w, h, mobile, dpr]] of Object.entries(SHAPES)) {
    for (const theme of ["light", "dark"]) {
      await mock("/__mock/reset");
      await mock("/__mock/mosaics/reset");
      const p = await device();
      await p.viewport(w, h, mobile, dpr);
      await signIn(p, `Polish short board ${shape} ${theme}`);
      await p.theme(theme);
      const b = await mock("/__mock/board", { session_id: "ses_8c1f2a9d4e70", kind: "confirm" });
      // (On a phone it stays in the chat until somebody opens it.)
      if (shape === "phone") await p.waitFor(`__mod('lib/store.ts').then((m) => m.state.boards['${b.id}'])`), await ws(p, `m.openBoard('${b.id}')`);
      await p.waitFor(`document.querySelector('.board-ask')`, 8000);
      await ws(p, `const id = m.paneShowingBoard('${b.id}'); if (id) m.focusPane(id);`);
      await p.waitFor(`document.querySelector('.pane.focused .board-ask')`, 8000);
      await p.eval(`(() => { const pane = document.querySelector('.pane.focused'); pane.style.height = '280px'; })()`);
      await sleep(500);
      const g = await p.eval(`(() => {
        const board = document.querySelector('.pane.focused .board');
        const body = board.querySelector('.board-body'), ask = board.querySelector('.board-ask'), prose = board.querySelector('.board-prose');
        const br = board.getBoundingClientRect(), cr = body.getBoundingClientRect(), ar = ask.getBoundingClientRect();
        prose.scrollTop = prose.scrollHeight;
        const last = prose.querySelector('.md > :last-child').getBoundingClientRect();
        ask.scrollTop = ask.scrollHeight;
        const actions = ask.querySelector('.ask-actions').getBoundingClientRect();
        return { boardH: br.height, bodyH: cr.height, askH: ar.height, overlap: cr.bottom > ar.top + 1,
          contentReachable: last.bottom <= cr.bottom + 1, actionsReachable: actions.bottom <= ar.bottom + 1,
          scroll: getComputedStyle(prose).overflowY, askScroll: getComputedStyle(ask).overflowY };
      })()`);
      check(g.bodyH >= 40 && g.askH <= g.boardH * 0.61 && !g.overlap, `${shape} ${theme}: a short whiteboard keeps room above the docked question`, g);
      check(g.contentReachable && g.actionsReachable && g.scroll === 'auto' && g.askScroll === 'auto', `${shape} ${theme}: the board's last words and answer buttons can both be reached`, g);
      await p.shot(`${SHOTS}/polish-${shape}-${theme}-short-board.png`);
      await p.close();
    }
  }

  // ── Settings → Web & voice: separate per-card saves, including edits while voice is saving ───────
  for (const [shape, [w, h, mobile, dpr]] of Object.entries(SHAPES)) {
    for (const theme of ["light", "dark"]) {
    await mock("/__mock/reset");
    const p = await device();
    await p.viewport(w, h, mobile, dpr);
    await signIn(p, `Polish settings ${shape} ${theme}`);
    await p.theme(theme);
    await ui(p, `m.openSettings('web')`);
    await p.waitFor(`document.querySelector('.settings-tab.active[data-tab="web"]') && document.querySelector('.set-voice, .settings-body form, form.stack')`, 8000).catch(() => {});
    await sleep(700);
    // The setup dot is an older-server hint. Modern automatic speech has no
    // missing-service dot, so exercise its tooltip with that explicit UI fixture.
    await p.eval(`__mod('lib/store.ts').then(m => { m.setState('server', 'voice_engine', undefined); m.setState('server', 'voice', false); })`);
    check(!!(await p.eval(`document.querySelector('.settings-tab .tab-dot')?.getAttribute('data-tip')`)), "the dot on Web & voice has words (a tooltip)");
    check(await p.eval(`!document.querySelector('#set-voice .sticky-actions')`), `${shape} ${theme}: clean voice settings offer no Save`);
    await p.eval(`document.querySelector('#set-voice .disclosure').click()`);
    await p.eval(`(() => { const e = document.querySelector('#set-voice [aria-label="Where speech is handled"]'); e.value = 'off'; e.dispatchEvent(new Event('change', {bubbles:true})); })()`);
    await p.waitFor(`document.querySelector('#set-voice .sticky-actions button')`, 5000);
    check(await p.eval(`document.querySelector('#set-voice .sticky-actions button').textContent.trim() === 'Save voice settings'`), `${shape} ${theme}: changing voice exposes its named Save`);
    await p.click('#set-voice .sticky-actions button');
    await p.waitFor(`!document.querySelector('#set-voice .sticky-actions')`, 6000);
    check((await rpc('get_voice')).enabled === false, `${shape} ${theme}: voice Save persists its card on the server`);

    await p.clickText('.search-choice .perm-label', 'Your SearXNG');
    check((await rpc('get_web_search')).search !== 'searxng', `${shape} ${theme}: a SearXNG without an address waits for it`);
    await field(p, '.search-own input[type="url"]', 'https://search.example.com');
    await p.click('.search-own button[type="submit"]');
    await p.waitFor(`document.querySelector('.search-own button[type="submit"]').disabled`, 6000);
    check((await rpc('get_web_search')).search === 'searxng' && (await rpc('get_voice')).enabled === false, `${shape} ${theme}: search's separate Save persists search, without changing voice`);

    await p.eval(`(() => { const e = document.querySelector('#set-voice [aria-label="Where speech is handled"]'); e.value = 'service'; e.dispatchEvent(new Event('change', {bubbles:true})); })()`);
    await p.waitFor(`document.querySelector('#set-voice [aria-label="Transcription service"]')`, 5000);
    await p.eval(`(() => { const e = document.querySelector('#set-voice [aria-label="Transcription service"]'); e.value = 'openai'; e.dispatchEvent(new Event('change', {bubbles:true})); })()`);
    await p.eval(`document.querySelector('#set-voice .disclosure[aria-expanded="false"]')?.click()`);
    await field(p, '#set-voice input[type="password"]', 'mock-submitted-key');
    await pick(p, '#set-voice select[aria-label="Speech language"]', 'en');
    await mock('/__mock/voice-save-delay?ms=1500');
    await p.click('#set-voice .sticky-actions button');
    await p.waitFor(`document.querySelector('#set-voice .sticky-actions button').disabled`, 5000);
    await pick(p, '#set-voice select[aria-label="Speech language"]', 'fr');
    await field(p, '#set-voice input[type="password"]', 'mock-replacement-key');
    await p.waitFor(`document.querySelector('#set-voice .sticky-actions button') && !document.querySelector('#set-voice .sticky-actions button').disabled`, 6000);
    const saved = await rpc('get_voice');
    const pending = await p.eval(`({ language: document.querySelector('#set-voice select[aria-label="Speech language"]').value, keyKept: document.querySelector('#set-voice input[type="password"]').value === 'mock-replacement-key' })`);
    check(saved.language === 'en' && pending.language === 'fr' && pending.keyKept, `${shape} ${theme}: a slow save stores only its submitted language and leaves a later language/key edit unsaved`, { serverLanguage: saved.language, ...pending });
    await mock('/__mock/voice-save-delay?ms=0');
    await p.click('#set-voice .sticky-actions button');
    await p.waitFor(`!document.querySelector('#set-voice .sticky-actions')`, 6000);
    check((await rpc('get_voice')).language === 'fr' && await p.eval(`document.querySelector('#set-voice input[type="password"]').value === ''`), `${shape} ${theme}: the second voice Save persists the pending edit and clears only that submitted key`);
    await p.shot(`${SHOTS}/polish-${shape}-${theme}-web-voice.png`);
    await p.close();
    }
  }

  // ── the pairing step ────────────────────────────────────────────────────────────────────────────
  for (const [shape, [w, h, mobile, dpr]] of Object.entries(SHAPES)) {
    for (const theme of ["light", "dark"]) {
    await mock("/__mock/reset?fresh=1");
    await mock("/__mock/mosaics/reset");
    const p = await device();
    await p.viewport(w, h, mobile, dpr);
    await signIn(p, `Polish pair ${shape}`).catch(() => {});
    await p.waitFor(`document.querySelector('.workspace')`, 10000).catch(() => {});
    await p.theme(theme);
    await sleep(500);
    await p.eval(`__mod('lib/ui.ts').then(m => { m.setSetupOpen(false); m.openSettings('devices'); })`);
    await p.waitFor(`document.querySelector('.dev-add-btn')`, 10000);
    await sleep(300);
    await p.click('.dev-add-btn');
    await p.waitFor(`document.querySelector('.menu-item')`, 5000);
    await p.clickText('.menu-item', 'Connect an app');
    await p.waitFor(`document.querySelector('.code-big')`, 8000).catch(() => {});
    await sleep(500);
    const pr = await p.eval(`(() => { const c = document.querySelector('.code-big'), q = document.querySelector('.pair-qr'); if (!c || !q) return null; const cr = c.getBoundingClientRect(), qr = q.getBoundingClientRect(); return { codeH: Math.round(cr.height), size: parseFloat(getComputedStyle(c).fontSize), sideBySide: cr.left >= qr.right - 2, stacked: cr.top >= qr.bottom - 2, copy: [...document.querySelectorAll('.pair-copies .link-btn')].map((b) => b.textContent.trim()) }; })()`);
    check(!!pr && pr.codeH < pr.size * 1.6, `${shape}: the pairing code is on one line`, pr);
    check(!!pr && (pr.sideBySide || pr.stacked), `${shape}: the code sits beside or under the QR code, never over it`, pr);
    check(!!pr && pr.copy.includes("Copy code"), `${shape}: copying the code is a labelled button`, pr);
    if (mobile) {
      const copies = await p.eval(`[...document.querySelectorAll('.pair-copies .link-btn')].map(e => { const r = e.getBoundingClientRect(); return { name: e.textContent.trim(), w: r.width, h: r.height }; })`);
      check(copies.length === 2 && copies.every(b => b.w >= 44 && b.h >= 44), `${shape} ${theme}: both pairing copy links have real 44px touch targets`, copies);
    }
    await p.shot(`${SHOTS}/polish-${shape}-${theme}-pair.png`);
    await p.close();
    }
  }

  // ── search hits and note previews: plain words, the match in bold ────────────────────────────────
  for (const [shape, [w, h, mobile, dpr]] of Object.entries(SHAPES)) {
    for (const theme of ["light", "dark"]) {
    await mock("/__mock/reset");
    const p = await device();
    await p.viewport(w, h, mobile, dpr);
    await signIn(p, `Polish search ${shape}`);
    await p.theme(theme);
    if (mobile) await ui(p, `m.setDrawerOpen(true)`);
    await sleep(600);
    await p.eval(`document.querySelector('.sidebar input').focus()`);
    await p.type("reconnect");
    await p.waitFor(`document.querySelector('.hit-snippet mark')`, 6000).catch(() => {});
    const hits = await p.eval(`[...document.querySelectorAll('[data-group="messages"] .hit-snippet')].map((e) => ({ text: e.textContent, marks: e.querySelectorAll('mark').length }))`);
    check(hits.length > 0 && hits.every((x) => x.marks >= 1 && !/\*\*|«|»|\`/.test(x.text)), `${shape}: message hits show the match in bold, with no markdown marks or « » left`, hits.slice(0, 3));
    const info = await rpc('create_session', { title: 'Fenced code search fixture' });
    await rpc('send', { session_id: info.id, content: [{ type: 'text', text: '```js\nconst fenceprobe = source;\n```' }], attachments: [] });
    await rpc('abort', { session_id: info.id });
    const raw = (await rpc('search', { query: 'fenceprobe', session_id: info.id, limit: 20 })).find(h => h.session_id === info.id && h.snippet.includes('const'));
    check(raw?.snippet === 'const «fenceprobe» = source;' && raw.count === 1 && raw.ts > 0, `${shape} ${theme}: the server answers with the line of code that holds the word, the word marked, how often and when`, raw);
    await p.eval(`document.querySelector('.sidebar input').select()`);
    await p.type('fenceprobe');
    await p.waitFor(`document.querySelector('.hit-snippet mark')?.textContent === 'fenceprobe'`, 6000);
    const codeHits = await p.eval(`[...document.querySelectorAll('[data-group="messages"] .hit-snippet')].map(e => ({ text: e.textContent, marks: [...e.querySelectorAll('mark')].map(m => m.textContent) }))`);
    check(codeHits.some(h => h.text.includes('const fenceprobe = source;') && h.marks.includes('fenceprobe') && !/\x60\x60\x60|«|»/.test(h.text)), `${shape} ${theme}: server-backed search retains fenced code and its highlighted match, without fence lines`, codeHits);
    // One hit for each chat: every source gets its own.
    for (const source of ['if (a < angleprobe && b > 0)', 'std::vector<angleprobe>', '<angleprobe value={a < b} />']) {
      const { id } = await rpc('create_session', { title: 'Angle search fixture' });
      await rpc('send', { session_id: id, content: [{ type: 'text', text: '```cpp\n' + source + '\n```' }], attachments: [] });
      await rpc('abort', { session_id: id });
    }
    await p.eval(`document.querySelector('.sidebar input').select()`); await p.type('angleprobe');
    await p.waitFor(`document.querySelector('.hit-snippet mark')?.textContent === 'angleprobe'`, 6000);
    const angles = await p.eval(`[...document.querySelectorAll('[data-group="messages"] .hit-snippet')].map(e => ({ text: e.textContent, marks: [...e.querySelectorAll('mark')].map(m => m.textContent), literal: !e.querySelector('angleprobe, script') }))`);
    check(['if (a < angleprobe && b > 0)', 'std::vector<angleprobe>', '<angleprobe value={a < b} />'].every(s => angles.some(h => h.text === s && h.marks.includes('angleprobe') && h.literal)), `${shape} ${theme}: server code comparisons, generics and JSX keep angle brackets and escaped highlighted text`, angles);
    await rpc("save_note", { title: "Camping trip", content: "# Camping trip\n\n# Day one\n\nPack the **tent**, the stove and `matches`. See [the list](https://example.com/list)." });
    await p.eval(`document.querySelector('.sidebar input').select()`);
    await p.type("tent");
    await p.waitFor(`document.querySelector('.nrow .hit-snippet mark')`, 6000).catch(() => {});
    const notes = await p.eval(`[...document.querySelectorAll('.nrow .hit-snippet')].map((e) => ({ text: e.textContent, marks: e.querySelectorAll('mark').length }))`);
    check(notes.length > 0 && notes.every((x) => !/^#|\*\*|\`|\]\(/.test(x.text)) && notes.some((x) => x.marks >= 1), `${shape}: a note's preview is plain words, the match in bold`, notes.slice(0, 3));
    await p.shot(`${SHOTS}/polish-${shape}-${theme}-search.png`);
    await p.close();
    }
  }

  // ── a scheduled task: plain words first, the expression under Custom ─────────────────────────────
  for (const [shape, [w, h, mobile, dpr]] of Object.entries(SHAPES)) {
    for (const theme of ["light", "dark"]) {
    await mock("/__mock/reset");
    const p = await device();
    await p.viewport(w, h, mobile, dpr);
    await signIn(p, `Polish job ${shape}`);
    await p.theme(theme);
    await ui(p, `m.setJobEditor({ job: null })`);
    await p.waitFor(`document.querySelector('.job-editor-view .when')`, 8000);
    await sleep(300);
    const labels = await formFields(p);
    check(labels.includes("When") && !labels.includes("Schedule") && !(await p.eval(`!!document.querySelector('.job-editor-view input[aria-label="Schedule expression"]')`)), `${shape}: "When" leads, with no cron expression in sight`, labels);
    check(await chosen(p, "How often") === "Every day" && await written(p, "Time") === "09:00", `${shape}: the default reads "Every day" at 09:00`);
    await choose(p, "How often", "Weekdays");
    await fillForm(p, "Time", "08:30");
    await sleep(200);
    check(await chosen(p, "How often") === "Weekdays" && await written(p, "Time") === "08:30", `${shape}: weekdays at 08:30 reads in words`);
    await p.clickText(".job-editor-view .form-kind button", "AI task");
    await fillForm(p, "Name", "Morning news");
    await fillForm(p, "What should it do?", "Tell me the news.");
    await p.shot(`${SHOTS}/polish-${shape}-${theme}-job.png`);
    await p.click(".job-editor-view button[type=submit]");
    await p.waitFor(`!document.querySelector('.job-editor-view')`, 6000).catch(() => {});
    const made = (await rpc("list_jobs")).find((j) => j.name === "Morning news");
    check(made?.schedule === "30 8 * * 1-5", `${shape}: saving stores the expression the server reads`, made?.schedule);
    // Opening it again finds the same words; Custom shows the expression and keeps it.
    await ui(p, `m.setJobEditor({ job: ${JSON.stringify(made ?? {})} })`);
    await p.waitFor(`document.querySelector('.job-editor-view .when')`, 6000).catch(() => {});
    check(await chosen(p, "How often") === "Weekdays" && await written(p, "Time") === "08:30", `${shape}: an existing task opens as weekdays at 08:30`);
    await choose(p, "How often", "Custom");
    check(await written(p, "Schedule expression") === "30 8 * * 1-5", `${shape}: Custom shows the expression to edit`);
    await p.close();
    }
  }

  // ── a chat's permissions: real 44px targets, and readable words folded/unfolded ────────────────
  for (const shape of ['phone', 'fold']) {
    for (const theme of ['light', 'dark']) {
      await mock('/__mock/reset');
      const [w, h, mobile, dpr] = SHAPES[shape];
      const p = await device();
      await p.viewport(w, h, mobile, dpr);
      await signIn(p, `Polish freedom ${shape} ${theme}`);
      await p.theme(theme);
      await openChat(p, 'ses_8c1f2a9d4e70');
      await p.eval(`document.querySelector('.pane.focused .title-btn').click()`);
      await optionsPage(p, 'permission');
      // Wait for the opening transform to settle before measuring the actual targets.
      await p.waitFor(`(() => { for (let e = document.querySelector('.tile-opts .perm-seg'); e; e = e.parentElement) {
        if (e.getAnimations().some(a => a.playState === 'running' && a.effect.getTiming().iterations !== Infinity)) return false;
      } return true; })()`, 5000);
      const seg = await p.eval(`(() => { const s = document.querySelector('.tile-opts .perm-seg'), o = s.closest('.tile-opts').getBoundingClientRect(); return { inside: o.width, cut: [...s.querySelectorAll('.menu-label, .menu-desc')].some(e => e.scrollWidth > e.clientWidth + 1 || !e.textContent.trim()), boxes: [...s.querySelectorAll('button')].map(b => { const r = b.getBoundingClientRect(); return { w: r.width, h: r.height, t: r.top, b: r.bottom }; }) }; })()`);
      check(!seg.cut && seg.boxes.every((b, i) => Math.abs(b.w - seg.boxes[0].w) < 1 && b.w > seg.inside - 20 && (!i || b.t >= seg.boxes[i - 1].b - 0.5)), `${shape} ${theme}: each permission has a row of its own as wide as the menu, name and meaning whole`, seg);
      check(seg.boxes.length === 4 && seg.boxes.every(b => b.w >= 44 && b.h >= 44), `${shape} ${theme}: all permissions have real 44px touch targets`, seg);
      await p.shot(`${SHOTS}/polish-${shape}-${theme}-freedom.png`);
      await p.close();
    }
  }

  finish();
});
