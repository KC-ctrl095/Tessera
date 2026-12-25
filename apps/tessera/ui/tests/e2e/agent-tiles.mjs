// Bot previews stay in chat, including sign-in requests. Only the user's explicit Watch opens a tile.
import { SHOTS, MOCK, check, device, finish, mock, run, signIn, sleep, unfold, wsClient, readEarlier } from "./cdp.mjs";

const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => { ${js} })`);
const B_SID = "ses_5a3e8f10c2d9";
const order = (p) => ws(p, `return m.workspace.order()`);
const boardPanes = (p, boardId) => ws(p, `return Object.values(m.workspace.panes).filter(x => x.content.boardId === '${boardId}').map(x => x.id)`);
const tilesOfKind = (p, type) => ws(p, `return Object.values(m.workspace.panes).filter(x => x.content.type === '${type}').length`);
const boards = async () => (await (await fetch(`${MOCK}/__mock/boards`)).json()).boards;
const waitFor = async (fn, ms = 6000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    await sleep(80);
  }
  return null;
};
const send = async (p, pane, text) => {
  await ws(p, `m.focusComposer('${pane}')`);
  await p.type(text);
  await p.key("Enter", "Enter");
  // Let the turn start before anything waits for the chat to be idle again.
  await sleep(500);
};
const idle = (probe, sid, ms = 20000) =>
  waitFor(async () => {
    const r = await probe.rpc("get_session", { session_id: sid });
    return r.result?.info?.status === "idle";
  }, ms);
const serverTiles = async (probe) => {
  const L = (await probe.rpc("get_mosaics")).result;
  return L.mosaics.flatMap((m) => m.tiles);
};

run(async () => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const probe = await wsClient("probe");
  const p = await device();
  await p.viewport(1440, 900);
  await signIn(p, "Desktop");
  await ws(p, `m.openSession('${B_SID}', { pane: m.workspace.focused() })`);
  await sleep(800);
  const C = await ws(p, `return m.workspace.order().find(id => m.workspace.panes[id].content.sessionId === '${B_SID}')`);
  const sel = (s) => `[data-pane-id="${C}"] ${s}`;

  // ── the agent browses: in the background ───────────────────────────────
  console.log("— browsing in the background");
  const tiles0 = (await order(p)).length;
  const urls0 = (await boards()).filter((b) => b.content.type === "url").length;
  await send(p, C, "go to router.lan and check the WAN status");
  await waitFor(() => p.eval(`/3 actions$/.test([...document.querySelectorAll('${sel(".turn-fold-sum")}')].at(-1)?.textContent.trim())`), 15000);
  await idle(probe, B_SID);
  await sleep(300);
  check((await boards()).filter((b) => b.content.type === "url").length === urls0, "the agent's browsing made no web view");
  check((await order(p)).length === tiles0, "…and no tile came up", { before: tiles0, after: (await order(p)).length });
  check(!(await serverTiles(probe)).some((t) => t.board_id), "…nor in the synced layout");
  // The finished turn folds into one line; one tap on it shows its steps, a row each.
  await unfold(p, `[data-pane-id="${C}"]`);
  await p.waitFor(`document.querySelectorAll('${sel(".work-step .tool-browser")}').length === 3`, 3000);
  await sleep(300);
  const rows = await p.eval(`[...document.querySelectorAll('${sel(".work-step .tool-browser > .tool-row")}')].map(r => ({ picture: r.querySelector('.tool-thumb img')?.clientWidth > 0, watch: r.querySelector('.tool-watch')?.textContent.trim() ?? '' }))`);
  check(rows.length === 3 && rows.every(r => r.picture), "opened, each step shows a small picture of the page", rows);
  check(rows.filter(r => r.watch).length === 1 && /Watch/.test(rows.at(-1).watch), "…and the latest one offers Watch (one button)", rows);
  check(!(await p.eval(`!!document.querySelector('${sel(".tool-show:not(.tool-watch)")}')`)), "no “Show tile”: there is no tile");
  await p.shot(`${SHOTS}/agent-tiles-steps-desktop.png`, await p.eval(`(() => { const r = document.querySelector('[data-pane-id="${C}"]').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`));

  // Watch: the live page opens where the user is, theirs.
  const active0 = await ws(p, `return m.workspace.active()`);
  // Opening the step list leaves it below the reading position. Bring the real
  // control into the scrollport, clear of the composer, before clicking it: as a
  // reader, or the chat goes back to its place while the pointer is on its way.
  const watch = JSON.stringify(sel(".tool-watch"));
  await readEarlier(p, sel('.transcript'));
  await p.eval(`document.querySelector(${watch}).scrollIntoView({ block: 'center', behavior: 'instant' })`);
  await p.waitFor(`(() => {
    const b = document.querySelector(${watch}), r = b?.getBoundingClientRect();
    return !!r && !b.disabled && b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  })()`);
  const original = (await order(p)).length;
  await p.click(sel(".tool-watch"));
  const watched = await waitFor(async () => (await boards()).find((b) => b.content.type === "url" && b.session_id === B_SID));
  check(!!watched && watched.by_user === true, "Watch makes the tab a web view of the user's", watched && { by_user: watched.by_user, url: watched.content.url });
  check(!!watched && /router\.lan\/next/.test(watched.content.url), "…at the page the agent was on", watched?.content.url);
  const wp = watched ? await waitFor(async () => (await boardPanes(p, watched.id)).length === 1) : null;
  check(!!wp, "…in one tile");
  check((await ws(p, `return m.workspace.active()`)) === active0, "…in the mosaic on screen");
  check(!!watched && (await ws(p, `const t = m.paneShowingBoard('${watched?.id}'); return !!t && m.workspace.paneWorkspace(t) === m.workspace.active()`)), "…beside the chat");
  await sleep(400);
  check(!(await p.eval(`!!document.querySelector('${sel(".tool-watch")}')`)), "watching: the step no longer offers Watch");

  // ── "show me": the agent's explicit show ───────────────────────────────
  console.log("— the agent shows a page when asked");
  const synced = await waitFor(async () => (await serverTiles(probe)).some(t => t.board_id === watched.id));
  check(!!synced, 'Watch is present in the shared layout before it is closed');
  await ws(p, `m.closePane(m.paneShowingBoard('${watched?.id}'))`);
  // The Watch tile closes asynchronously. Sample the original chat layout
  // only once both copies agree the explicit tile has gone.
  const closed = await waitFor(async () => (await order(p)).length === original &&
    !(await boardPanes(p, watched.id)).length && !(await serverTiles(probe)).some(t => t.board_id === watched.id));
  check(!!closed, 'Watch closes locally and in the shared layout');
  await ws(p, `m.focusPane('${C}')`);
  await p.waitFor(`document.querySelector('${sel('.composer textarea')}')?.closest('.pane').classList.contains('focused')`);
  const n1 = original;
  await send(p, C, "show me trails.example.com please");
  await idle(probe, B_SID);
  await sleep(500);
  const shown = (await boards()).filter((b) => b.content.type === "url" && b.session_id === B_SID && /trails\.example\.com/.test(b.content.url));
  check(shown.length === 1 && !shown[0].by_user, "“show me” puts the agent's page up", shown.map((b) => b.content.url));
  const view = `.inline-web[data-web-board="${shown[0]?.id}"]`;
  const afterShow = await order(p);
  check(afterShow.length === n1 && !(await boardPanes(p, shown[0]?.id)).length && !((await serverTiles(probe)).some(t=>t.board_id===shown[0]?.id)), 'show leaves the local and shared layouts intact', { n1, afterShow, watched: await boardPanes(p, watched.id), shown: await boardPanes(p, shown[0]?.id) });
  const full = sel('.inline-full');
  await p.waitFor(`document.querySelector('${view} img')?.naturalWidth >= 720`);
  check(await p.eval(`(() => {
    const v = document.querySelector('${view}');
    // The line of the turn that put the page up is the last one above it (an older plan can stand below).
    const line = [...v.closest('.transcript-inner').querySelectorAll('.work-head')].findLast(e => e.compareDocumentPosition(v) & Node.DOCUMENT_POSITION_FOLLOWING);
    return !v.closest('.turn-fold, .work-history') && line?.getAttribute('aria-expanded') === 'false' && v.querySelector('img').clientWidth >= v.clientWidth - 2 && !document.querySelector('${sel('.web-view')}');
  })()`), 'the full-width picture is outside folded steps without a live browser');
  await p.shot(`${SHOTS}/show-in-chat.png`);
  const clickInline = async selector => {
    // A chat that follows its end puts a script's scroll back: scroll away like a reader first,
    // or the button moves from under the pointer.
    await readEarlier(p, sel('.transcript'));
    await p.eval(`document.querySelector('${selector}').scrollIntoView({block:'center', behavior:'instant'})`);
    await sleep(350);
    await p.click(selector);
  };
  await clickInline(view + ' .inline-web-open');
  await p.waitFor(`document.querySelector('${full} .wv-canvas.shown')`);
  check(await p.eval(`document.querySelector('${full} .wv-input').value.includes('trails.example.com') && !document.querySelector('${full} [aria-label="Close tile"]')`), 'the right page fills the original tile and its controls cannot close the chat');
  await p.shot(`${SHOTS}/show-live-here.png`);
  await clickInline(full + ' .reader-back');
  await p.waitFor(`!document.querySelector('${full}') && document.activeElement === document.querySelector('${view} .inline-web-open')`);
  check((await order(p)).length === n1 && await ws(p, `return m.workspace.focused() === '${C}' && m.workspace.panes['${C}'].content.sessionId === '${B_SID}'`), 'closing the live preview leaves the chat and focus intact');

  // ── a sign-in only the user can do ─────────────────────────────────────
  console.log("— handed over to sign in");
  await send(p, C, "sign in to bank.example and check my balance");
  const asking = await waitFor(async () => (await boards()).find((b) => b.ask && b.session_id === B_SID && b.content.type === "url"), 10000);
  check(!!asking, "the agent hands the page over with a question on it");
  check(!!asking && /Sign in to bank\.example/.test(asking.ask.prompt), "…saying why", asking?.ask?.prompt);
  check((await order(p)).length === n1 && !(await boardPanes(p, asking.id)).length, 'handoff leaves the layout untouched');
  await p.waitFor(`document.querySelector('.chat-ask .inline-web-open')`);
  await clickInline('.chat-ask .inline-web-open');
  await p.waitFor(`document.querySelector('${full} .wv-canvas.shown')`);
  check(await p.eval(`document.querySelector('${full} .wv-input').value.includes('bank.example')`), 'the handoff opens the requested site in this chat');
  await p.key('Escape', 'Escape', 0, 27);
  await p.waitFor(`!document.querySelector('${full}') && document.activeElement.matches('.chat-ask .inline-web-open')`);
  const labels = await p.eval(`[...document.querySelectorAll('.chat-ask .ask-actions button')].map(b => b.textContent.trim())`);
  check(JSON.stringify(labels) === JSON.stringify(["Done", "I can't"]), "the chat asks Done or I can't", labels);
  check(await p.eval(`/Needs your answer/.test(document.querySelector('.chat-ask .ask-prompt .icon')?.getAttribute('aria-label'))`), 'handoff is labelled');
  check(await p.eval(`/Sign in to bank/.test(document.querySelector('.chat-ask .ask-prompt')?.textContent)`), 'the reason stays in chat');
  await p.shot(`${SHOTS}/agent-tiles-needs-user-desktop.png`);
  await clickInline('.chat-ask .ask-actions .btn-primary');
  await idle(probe, B_SID);
  await sleep(300);
  const last = await p.eval(`[...document.querySelectorAll('${sel(".msg-assistant")}')].pop()?.textContent ?? ''`);
  check(/signed in/.test(last), "Done: the agent carries on", last.slice(0, 120));

  // ── notes and whiteboards: cards ───────────────────────────────────────
  console.log("— notes and boards are cards");
  const notes0 = await tilesOfKind(p, "note");
  await send(p, C, "take a note about the router settings");
  await idle(probe, B_SID);
  await sleep(400);
  check((await tilesOfKind(p, "note")) === notes0, "a note the agent writes doesn't open a tile");
  const card = await p.eval(`(() => { const c = [...document.querySelectorAll('${sel(".note-card")}')].pop(); return c ? c.textContent : null; })()`);
  check(!!card && /Router settings/i.test(card) && /Open/.test(card), "…it's a card in the chat with Open", card);
  await p.eval(`[...document.querySelectorAll('${sel(".note-card")}')].pop().click()`);
  await sleep(500);
  check((await tilesOfKind(p, "note")) === notes0 + 1, "Open shows it in a tile");

  const wb0 = await tilesOfKind(p, "whiteboard");
  const nb0 = (await boards()).length;
  await send(p, C, "sketch the network for me");
  await idle(probe, B_SID);
  await sleep(400);
  check((await boards()).length === nb0 + 1, "the agent made a whiteboard");
  check((await tilesOfKind(p, "whiteboard")) === wb0, "…without a tile");
  // A visual is drawn right in the chat (inline-visuals has the details), with a single enlargement action.
  const drawn = await waitFor(() => p.eval(`(() => { const v = [...document.querySelectorAll('${sel(".ivis")}')].pop(); return v && v.querySelector('.ivis-frame-box.ready iframe.ivis-frame') && v.querySelector('[aria-label="Enlarge visual"]') ? v.querySelector('.ivis-title').textContent : null; })()`), 6000);
  check(!!drawn, "…drawn in the chat, with Full screen", drawn);
  await send(p, C, "illustrate it with an image");
  await idle(probe, B_SID);
  await sleep(500);
  check((await tilesOfKind(p, "whiteboard")) === wb0, "an image the agent shares opens no tile");
  const inline = await p.eval(`(() => { const i = [...document.querySelectorAll('${sel(".ivis-image img")}')].pop(); return i ? { w: i.getBoundingClientRect().width, loaded: i.complete && i.naturalWidth > 0 } : null; })()`);
  check(!!inline && inline.w > 100 && inline.loaded, "…it shows in the chat itself", inline);
  await p.shot(`${SHOTS}/agent-tiles-cards-desktop.png`, await p.eval(`(() => { const r = document.querySelector('[data-pane-id="${C}"]').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`));
  if (inline) {
    await p.eval(`[...document.querySelectorAll('${sel(".ivis-image")}')].pop().click()`);
    // The viewer is its own chunk, loaded the first time.
    const viewer = await waitFor(() => p.eval(`!!document.querySelector('.lightbox-view, .lightbox')`), 6000);
    check(!!viewer, "a tap views it full size");
    await p.key("Escape");
    await sleep(300);
  }

  // ── in mosaic 2: shown beside the chat there, the user stays there ──────
  console.log("— mosaic 2");
  const other = (await probe.rpc("create_session", {})).result;
  await ws(p, `m.newWorkspace()`);
  await sleep(500);
  const m2 = await ws(p, `return m.workspace.active()`);
  await ws(p, `m.openSession('${other.id}', { pane: m.workspace.focused() })`);
  await sleep(700);
  const C2 = await ws(p, `return m.workspace.order().find(id => m.workspace.panes[id].content.sessionId === '${other.id}')`);
  check((await ws(p, `return m.workspace.active()`)) === m2 && !!C2, "a chat in a new mosaic 2", { m2, C2 });
  await send(p, C2, "show me example.net");
  await sleep(300);
  await idle(probe, other.id);
  await sleep(800);
  const s2 = (await boards()).find((b) => b.content.type === "url" && /example\.net/.test(b.content.url));
  check((await ws(p, `return m.workspace.active()`)) === m2, "the user stays in mosaic 2");
  check(s2 && ! (await boardPanes(p,s2.id)).length && await p.eval(`!!document.querySelector('[data-pane-id="${C2}"] [data-web-board="${s2.id}"]')`), 'the page appears inside its chat in mosaic 2');
  console.log("desktop errors:", p.errors);
  check(!p.errors.length, "no page errors (desktop)");
  await p.close();

  // ── the phone ──────────────────────────────────────────────────────────
  console.log("— phone");
  const ph = await device();
  await ph.viewport(412, 915, true, 2.625);
  await signIn(ph, "Phone");
  const visBox = (s) => ph.eval(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(s)})].find(e => { const r = e.getBoundingClientRect(); return r.width && r.left >= 0 && r.right <= innerWidth; }); if (!e) return null; const r = e.getBoundingClientRect(); return { cx: r.x + r.width / 2, cy: r.y + r.height / 2 }; })()`);
  await ws(ph, `m.switchWorkspace(0); m.openSession('${B_SID}', { beside: true })`);
  await sleep(800);
  const PC = await ws(ph, `return m.workspace.focused()`);
  const before = (await order(ph)).length;
  const urlsBefore = (await boards()).filter((b) => b.content.type === "url").length;
  await ws(ph, `m.focusComposer('${PC}')`);
  await ph.type("go to garden.example.com please");
  let bx = await visBox(`[data-pane-id="${PC}"] .send-btn[aria-label="Send"]`);
  await ph.tap(bx.cx, bx.cy);
  // The same phone just restored a long chat full of old browser steps.
  // Wait for this turn, not three thumbnails from the previous one.
  await ph.waitFor(`document.querySelector('[data-pane-id="${PC}"] .transcript').textContent.includes('go to garden.example.com please')`, 15000);
  await idle(probe, B_SID);
  await sleep(500);
  check((await boards()).filter((b) => b.content.type === "url").length === urlsBefore, "on the phone too, browsing makes no web view");
  check((await order(ph)).length === before && (await ws(ph, `return m.workspace.focused()`)) === PC, "…and the phone stays on the chat", { before, now: (await order(ph)).length });
  // Open just this turn. Unfolding an entire desktop history can move the
  // phone back to the first message before the tap lands.
  const phonePane = `[data-pane-id="${PC}"]`;
  // This chat's unfinished goal has its own line after the last turn: not the turn's.
  const turns = `${phonePane} .item-fold:not([data-fold="current-plan"])`;
  const turn = `[...document.querySelectorAll('${turns} .turn-fold-head')].at(-1)`;
  await ph.waitFor(`${turn}?.getAttribute('aria-expanded') === 'false'`);
  const key = await ph.eval(`${turn}.closest('[data-fold]').dataset.fold`);
  await ph.eval(`${turn}.click()`);
  // Work is in rows after the turn's line. Only read siblings of the last line,
  // never a Watch button or a picture from an earlier visit.
  const after = `${phonePane} .item-fold[data-fold="${key}"]:has(.turn-fold.open) ~`;
  const steps = `${after} .work-step .tool-browser`;
  await ph.waitFor(`document.querySelectorAll('${steps}[data-status="ok"]').length === 3`);
  // (What a step of the browser has beside its line is a part of its own: it comes a moment after the first such line.)
  check(await ph.waitFor(`document.querySelectorAll('${steps} .tool-thumb img').length === 3`, 3000).then(() => true, () => false), 'all three garden steps have pictures');
  await ph.shot(`${SHOTS}/agent-tiles-steps-phone.png`);
  const latest = `[...document.querySelectorAll('${steps}')].at(-1)?.querySelector('.tool-watch')`;
  await ph.waitFor(`${latest}?.clientWidth > 0`);
  // An earlier row may finish laying out just after scrollIntoView. Tap
  // only once the button stays under the same point for several frames.
  bx = await waitFor(() => ph.eval(`(async () => {
    const button = ${latest};
    if (!button || button.disabled) return false;
    const chat = button.closest('.transcript');
    chat.scrollTop = chat.scrollHeight;
    const r = button.getBoundingClientRect();
    const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
    for (let i = 0; i < 5; i++) {
      await new Promise(requestAnimationFrame);
      if (!button.contains(document.elementFromPoint(cx,cy))) return false;
    }
    return { cx,cy };
  })()`));
  check(!!bx, "…and Watch on the latest", bx || await ph.eval(`(() => { const b = ${latest}, r = b?.getBoundingClientRect(); return [r?.x,r?.y,r?.width,r?.height,document.elementFromPoint(r?.x||0, r?.y||0)?.className]; })()`));
  if (bx) await ph.tap(bx.cx, bx.cy);
  const pw = await waitFor(async () => (await boards()).find((b) => b.content.type === "url" && new URL(b.content.url).hostname === 'garden.example.com'));
  await sleep(800);
  const focusedIsIt = pw ? await ws(ph, `const f = m.workspace.focused(); return m.workspace.panes[f]?.content.boardId === '${pw.id}'`) : false;
  check(!!pw && pw.by_user && focusedIsIt, "Watch on the phone opens the page and goes to it", pw && { by_user: pw.by_user, focusedIsIt });
  await ph.shot(`${SHOTS}/agent-tiles-watch-phone.png`);
  // Asked to see a page on the phone: the page is shown in chat.
  await ws(ph, `m.focusPane('${PC}')`);
  await sleep(400);
  await ws(ph, `m.focusComposer('${PC}')`);
  await ph.type("show me example.com");
  bx = await visBox(`[data-pane-id="${PC}"] .send-btn[aria-label="Send"]`);
  if (bx) await ph.tap(bx.cx, bx.cy);
  const ps = await waitFor(async () => (await boards()).find((b) => b.content.type === "url" && new URL(b.content.url).hostname === 'example.com' && !b.by_user), 12000);
  await sleep(1200);
  check(!!ps && !(await boardPanes(ph,ps.id)).length, 'phone show adds no tile');
  const phoneView = `[data-pane-id="${PC}"] [data-web-board="${ps.id}"]`;
  // The server's large picture (details.preview) fills the result; the small step picture never stretches into it.
  await ph.waitFor(`document.querySelector('${phoneView} .inline-web-shot img')?.naturalWidth >= 1000`).catch(() => {});
  check(await ph.eval(`(() => { const v = document.querySelector('${phoneView}'), img = v?.querySelector('.inline-web-shot img');
    return !!img && img.naturalWidth >= 1000 && img.clientWidth >= v.clientWidth - 2 && !v.querySelector('.inline-web-thumb') && v.querySelector('.inline-web-open').textContent.includes('example.com') && !document.querySelector('[data-pane-id="${PC}"] .web-view'); })()`), 'the page shows as its large picture in the chat, with no live browser');
  await ph.eval(`document.querySelector('${phoneView} .inline-web-open').scrollIntoView({block:'center',behavior:'instant'})`);
  await sleep(400);
  bx = await visBox(phoneView+' .inline-web-open');
  await ph.tap(bx.cx,bx.cy);
  await ph.waitFor(`document.querySelector('[data-pane-id="${PC}"] .inline-full .wv-canvas.shown')`);
  check(await ws(ph, `return m.workspace.focused() === '${PC}'`), 'live preview tap stays on the phone chat');
  await ph.shot(`${SHOTS}/agent-tiles-show-phone.png`);
  console.log("phone errors:", ph.errors);
  check(!ph.errors.length, "no page errors (phone)");
  await ph.close();
  probe.close();
  finish();
});
