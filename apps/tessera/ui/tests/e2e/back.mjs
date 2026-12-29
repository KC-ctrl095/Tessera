// Back undoes the last step: the chat I came from, the search a chat was picked in, the tile I closed or opened, a
// page or a dialog first. Where the list covers the chats, one picked in it leads back to the list. Only from there, or
// from the first screen, it leaves the app. What nobody did here (another device, a chat
// that was deleted) is no step, nor is going sideways to an open tile. Nothing typed gets lost on the way, a closed
// tile comes back with its words. A folded phone, an unfolded one, a tablet, a computer.
import { SHOTS, SPLIT, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const A = "ses_8c1f2a9d4e70", B = "ses_7d3a91e5c4b2", C = "ses_7a1c5e93b2d0", D = "ses_f01d7e2a9b31";
const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then((m) => { ${js} })`);
/** What the tile in use shows, and all of them. */
const at = (p) => ws(p, `const of = (id) => { const c = m.workspace.panes[id]?.content; return c?.type === 'chat' ? c.sessionId ?? 'new' : c?.type ?? null; }; return { here: of(m.workspace.focused()), tiles: m.workspace.order().map(of) }`);
/** How many presses of Back find something to close or to undo (0: the next one leaves). */
const LEFT = `__mod('components/primitives.tsx').then((m) => m.openLayers().length)`;
const top = (p) => p.eval(LEFT);
const back = async (p) => { await p.eval(`history.back()`); await sleep(500); };
const go = async (p, id, opts = `{ pane: m.workspace.focused() }`) => { await ws(p, `m.openSession('${id}', ${opts})`); await sleep(350); };
const ready = async (p) => {
  await p.waitFor(`performance.getEntriesByType('resource').some((e) => /lib\\/trail/.test(e.name))`, 15000);
  await sleep(400);
};
const start = async (name, w, h, touch, part) => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const p = await device();
  await p.viewport(w, h, touch, touch ? 2 : 1, part);
  await signIn(p, name);
  await ready(p);
  return p;
};
const tap = async (p, sel, words = "") => {
  const b = await p.eval(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((e) => e.textContent.includes(${JSON.stringify(words)}) && e.getClientRects().length); if (!e) return null; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  if (!b) throw new Error(`nothing to tap: ${sel} ${words}`);
  await p.tap(b[0], b[1]);
  await sleep(450);
};
/** A finger drawn sideways over the chat's header line, as quick as a person does it. */
const swipe = async (p, x0, x1) => {
  const y = await p.eval(`(() => { const r = document.querySelector('.pane.focused .pane-head').getBoundingClientRect(); return r.top + r.height / 2; })()`);
  const at = (x) => [{ x, y, id: 0 }];
  await p.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(x0) });
  for (let k = 1; k <= 10; k++) {
    await p.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(x0 + ((x1 - x0) * k) / 10) });
    await sleep(16);
  }
  await p.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(700);
};
const typed = (p) => p.eval(`document.querySelector('.pane.focused .composer textarea').value`);
const write = async (p, words) => {
  await p.eval(`document.querySelector('.pane.focused .composer textarea').focus()`);
  await p.type(words);
  await sleep(150);
};
const drawer = (p) => p.eval(`(() => { const d = document.querySelector('.drawer-layer.open'); return d && { word: d.querySelector('.sb-search input').value }; })()`);

run(async () => {
  // ── a phone, also a folded one: from the list into a chat, and back the way one came. Never into the chat before: whoever
  //    pressed once too often would write in the wrong one ──
  let p;
  for (const [w, h] of [[344, 882], [412, 915]]) {
    console.log(`— phone ${w}`);
    p = await start(`Back phone ${w}`, w, h, true);
    const first = await top(p);
    await tap(p, ".recent-row");
    const one = (await at(p)).here;
    check(/^ses_/.test(one) && (await top(p)) !== first, `${w}: a chat picked on the start page is a step`, one);
    await tap(p, ".pane.focused .head-menu");
    await tap(p, ".drawer-layer.open .sb-search input");
    await p.type("healthz");
    await p.waitFor(`document.querySelector('.drawer-layer.open [data-group="chats"] .srow-main')`, 6000);
    await sleep(700);
    await tap(p, `.drawer-layer.open [data-group="chats"] .srow-main`);
    const two = (await at(p)).here;
    check(!(await drawer(p)) && two !== one && /^ses_/.test(two), `${w}: a chat found in the list opens over it`, two);
    // From there into another one (a link, a notice, "Open"): Back leads to the chat that was left.
    await go(p, D, `{ newPane: true }`);
    check((await at(p)).here === D, `${w}: (another chat is opened from it)`, await at(p));
    await back(p);
    check((await at(p)).here === two && !(await drawer(p)), `${w}: Back leads from a chat that was opened from another one to that one`, await at(p));
    await back(p);
    check((await drawer(p))?.word === "healthz" && (await at(p)).here === two, `${w}: …and from a chat picked in the list to the list, with the word it was found by`, { drawer: await drawer(p), at: await at(p) });
    await p.shot(`${SHOTS}/back-list-${w}.png`);
    await tap(p, `.drawer-layer.open [data-group="chats"] .srow-main`);
    check(!(await drawer(p)) && (await at(p)).here === two, `${w}: (into it again)`, await at(p));
    await back(p);
    check((await drawer(p))?.word === "healthz" && (await at(p)).here === two && (await top(p)) === 0, `${w}: …and to the list again`, { drawer: await drawer(p), at: await at(p), left: await top(p) });
    await p.eval(`history.back()`);
    await p.waitFor(`!document.querySelector('.app')`, 5000).catch(() => {});
    check(await p.eval(`!document.querySelector('.app')`), `${w}: …where Back leaves the app`);
    await p.close();

    // A file is a step too, wherever one has read to in it.
    p = await start(`Back file ${w}`, w, h, true);
    const files = await wsClient("Back files");
    const file = (await files.rpc("mock_share", { session_id: B, name: "build.log", text: Array.from({ length: 400 }, (_, i) => `line ${i} of what was built`).join("\n") })).result;
    files.close();
    await go(p, B);
    await p.waitFor(`document.querySelector('.shared-file[data-file="${file.id}"] .shared-file-main')`, 8000);
    await sleep(400);
    await tap(p, `.shared-file[data-file="${file.id}"] .shared-file-main`);
    await p.waitFor(`document.querySelector('.pane.focused .cm-scroller')`, 8000);
    for (const y of [700, 1500, 2600]) { await p.eval(`document.querySelector('.pane.focused .cm-scroller').scrollTop = ${y}`); await sleep(350); }
    check((await at(p)).here === "file" && (await p.eval(`document.querySelector('.pane.focused .cm-scroller').scrollTop`)) > 2000, `${w}: (a file of the chat is open, and read)`, await at(p));
    await back(p);
    check((await at(p)).here === B, `${w}: Back returns from an opened file to its chat with one press`, await at(p));
    check(!p.errors.length, `no page errors (phone ${w})`, p.errors);
    await p.close();
  }

  p = await start("Back order", 344, 882, true);
  await go(p, A);
  await go(p, B);
  // What is open goes first, one at a time.
  await tap(p, ".pane.focused .title-menu");
  await p.waitFor(`document.querySelector('.tile-opts:not(.tile-opts-loading) [data-page="settings"]')`, 8000);
  await sleep(250);
  await tap(p, `.tile-opts [data-page="settings"]`);
  await back(p);
  check(await p.eval(`!!document.querySelector('.tile-opts [data-page="settings"]')`), "in the chat's menu Back goes from a page to its list");
  await back(p);
  check(!(await p.eval(`!!document.querySelector('.tile-opts')`)) && (await at(p)).here === B, "…then the menu closes, the chat stays");
  await p.eval(`__mod('lib/ui.ts').then((m) => m.openSettings())`);
  await p.waitFor(`document.querySelector('.settings')`, 8000);
  await back(p);
  check(!(await p.eval(`!!document.querySelector('.settings')`)) && (await at(p)).here === B, "Back closes a page before it undoes a step");
  await back(p);
  check((await at(p)).here === A, "…then the chat before is there");
  // Walked back by hand, that step is done with.
  const was = await top(p);
  await go(p, B);
  check((await top(p)) !== was, "to another chat is a step");
  await go(p, A);
  await sleep(300);
  check((await top(p)) === was, "…and going back to the first by hand undoes it", [await top(p), was]);
  // Closed by mistake, with words begun in it: the X takes the tile, Back brings it and them.
  await go(p, B);
  await write(p, "Not yet sent");
  await tap(p, ".pane.focused .head-close");
  check((await at(p)).here === "new" && (await typed(p)) === "", "(its last tile closed, a phone shows the start page)", await at(p));
  await back(p);
  let has = { ...(await at(p)), words: await typed(p) };
  check(has.here === B && has.tiles.length === 1 && has.words === "Not yet sent", "Back brings a closed chat back with the words begun in it, and no second tile stays", has);
  await p.eval(`(() => { const e = document.querySelector('.pane.focused .composer textarea'); e.value = ''; e.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await go(p, A);
  await ws(p, `m.newChat({ beside: true })`);
  await sleep(350);
  await write(p, "A new thought");
  await tap(p, ".pane.focused .head-close");
  check((await at(p)).here === A && (await typed(p)) === "", "(a new chat in a tile of its own, closed)", await at(p));
  await back(p);
  has = { ...(await at(p)), words: await typed(p) };
  check(has.here === "new" && has.tiles.length === 2 && has.words === "A new thought", "…and a new chat nobody has sent yet as well", has);
  await p.eval(`(() => { const e = document.querySelector('.pane.focused .composer textarea'); e.value = ''; e.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  // (Half a second after something went, a second press on the spot of the first is none: lib/twice.ts.)
  await sleep(400);
  await tap(p, ".pane.focused .head-close");
  check((await at(p)).tiles.join() === A, "(only the first chat is left)", await at(p));
  // A chat that is gone is skipped.
  const probe = await wsClient("Back probe");
  await go(p, B);
  await go(p, C);
  await probe.rpc("delete_session", { session_id: B });
  await p.waitFor(`__mod('lib/store.ts').then((m) => !m.state.sessions['${B}'])`, 5000);
  await back(p);
  await sleep(500);
  check((await at(p)).here === A, "Back skips a chat that was deleted meanwhile", await at(p));
  check(!p.errors.length, "no page errors (cover)", p.errors);
  await p.close();
  // On a tablet's split screen, what I opened gets to the server a moment later. Gone back by then, I stay where I am.
  p = await start("Back split", 344, 882, true, SPLIT);
  await go(p, A);
  await probe.rpc("mock_mosaics_latency", { ms: 900 });
  await go(p, C);
  await sleep(400);
  await back(p);
  check((await at(p)).here === A, "Back while the chat I leave is still on its way to the server", await at(p));
  await sleep(1500);
  check((await at(p)).here === A, "…and once it has got there I am still where I went back to", await at(p));
  await probe.rpc("mock_mosaics_latency", { ms: 0 });
  const held = async () => (await probe.rpc("get_mosaics")).result.mosaics.flatMap((m) => m.tiles.map((t) => t.session_id));
  for (let k = 0; k < 20 && (await held()).includes(C); k++) await sleep(250);
  check((await held()).join() === A, "…on the server too", await held());
  check(!p.errors.length, "no page errors (split screen)", p.errors);
  await p.close();
  p = null;

  // ── whatever lies over the chat: Back closes it, and only it ──
  for (const [name, w, h, touch] of [["cover", 344, 882, true], ["computer", 1440, 900, false]]) {
    const LAYERS = [
      ["the overview of the open tiles", "ui", "setOverviewOpen(true)", "overviewOpen()"],
      ["all mosaics", "mosaicsPage", "openMosaics()", "mosaicsOpen()"],
      ["Settings", "ui", "openSettings()", "settingsTab()"],
      ["the search of everything", "ui", "setPaletteOpen(true)", "paletteOpen()"],
      ["the archive", "ui", "setArchivedOpen(true)", "archivedOpen()"],
      ["a new scheduled task", "ui", "openJobEditor()", "jobEditor()"],
      ["a new bot", "ui", "openBotEditor()", "botEditor()"],
      ["a new channel", "ui", "openChannelEditor()", "channelEditor()"],
      ["a server to add", "ui", "setAddServerOpen({})", "addServerOpen()"],
      ["the list of keys", "ui", "setCheatsheetOpen(true)", "cheatsheetOpen()"],
      ...(touch ? [["the list of chats", "ui", "setDrawerOpen(true)", "drawerOpen()"]] : []),
    ].filter(([, , open]) => touch || !open.startsWith("setOverview"));
    for (const [what, file, open, is] of LAYERS) {
      if (!p || p.away) { p = await start(`Back over ${name}`, w, h, touch); await go(p, A); await go(p, B); p.away = false; }
      const under = await top(p), stood = JSON.stringify(await at(p));
      await p.eval(`__mod('lib/${file}.ts').then((m) => { m.${open}; })`);
      const came = await p.waitFor(`${LEFT}.then((n) => n !== ${under})`, 8000).then(() => true, () => false);
      await sleep(400);
      await back(p);
      p.away = !(await p.eval(`!!document.querySelector('.app')`));
      const now = p.away ? "the app is left" : { open: await p.eval(`__mod('lib/${file}.ts').then((m) => !!m.${is})`), top: (await top(p)) === under, at: JSON.stringify(await at(p)) === stood };
      check(came && !p.away && !now.open && now.top && now.at, `${name}: Back closes ${what}, and only that`, { came, now });
      if (p.away) await p.close();
    }
    if (!p.away) {
      const stood = JSON.stringify(await at(p)), menu = `!!document.querySelector('.menu-pop')`;
      await p.eval(`__mod('components/primitives.tsx').then((m) => m.openMenu(document.querySelector('.pane.focused .pane-head'), [{ label: 'One', onSelect() {} }]))`);
      const came = await p.waitFor(menu, 8000).then(() => true, () => false);
      await back(p);
      check(came && !(await p.eval(menu)) && JSON.stringify(await at(p)) === stood, `${name}: Back closes a small menu, and only that`, { came, at: await at(p), stood });
      await p.close();
    }
    p = null;
  }

  // ── sideways is no step: Back undoes what was opened, however often I swiped since ──
  p = await start("Back sideways", 344, 882, true);
  await go(p, A);
  await go(p, B, `{ beside: true }`);
  const lies = await top(p);
  await swipe(p, 60, 300);
  check((await at(p)).here === A && (await top(p)) === lies, "a swipe to the chat before is no step", [await at(p), await top(p), lies]);
  await swipe(p, 300, 60);
  check((await at(p)).here === B && (await top(p)) === lies, "…nor is the swipe back", [await at(p), await top(p), lies]);
  await back(p);
  check((await at(p)).tiles.join() === A, "Back closes the chat that was opened, whatever was swiped since", await at(p));
  await go(p, B, `{ beside: true }`);
  await swipe(p, 60, 300);
  await back(p);
  await sleep(300);
  check((await at(p)).here === "new" && (await at(p)).tiles.includes(B), "where a swipe has led back already, Back goes one step further at once", await at(p));
  await p.close();

  // ── nothing typed gets lost ──
  p = await start("Back words", 344, 882, true);
  await go(p, A);
  await write(p, "half a thought");
  await go(p, B);
  await write(p, "another half");
  await back(p);
  check((await at(p)).here === A && (await typed(p)) === "half a thought", "Back leads to the chat before with what I had begun to write in it", [await at(p), await typed(p)]);
  await go(p, B);
  check((await typed(p)) === "another half", "…and what I had begun in the other one is still there", await typed(p));
  check(!p.errors.length, "no page errors (sideways, words)", p.errors);
  await p.close();

  // ── an unfolded phone: two tiles ──
  console.log("— opened Fold");
  p = await start("Back fold", 693, 769, true);
  await go(p, A);
  const single = await top(p);
  await go(p, B, `{ beside: true }`);
  // A small menu is no sheet here, and Back closes it all the same.
  const stays = async () => (await p.eval(`!!document.querySelector('.app')`)) && (await at(p)).tiles.join() === `${A},${B}`;
  await tap(p, ".pane.focused .title-menu");
  await p.waitFor(`document.querySelector('.tile-opts:not(.tile-opts-loading) [data-page="settings"]')`, 8000);
  await sleep(250);
  await tap(p, `.tile-opts [data-page="settings"]`);
  await back(p);
  check((await stays()) && await p.eval(`!!document.querySelector('.tile-opts [data-page="settings"]')`), "in a chat's menu beside its title Back goes from a page to the list");
  await back(p);
  check((await stays()) && !(await p.eval(`!!document.querySelector('.tile-opts')`)), "…then the menu closes, and both chats stay");
  await tap(p, ".tb-new-more");
  await p.waitFor(`document.querySelector('.menu-item')`, 8000);
  await back(p);
  check((await stays()) && !(await p.eval(`!!document.querySelector('.menu-item')`)), "…and so does the menu of new things");
  await ws(p, `m.focusPane(m.workspace.order()[0])`);
  await sleep(300);
  const steady = await top(p);
  await ws(p, `m.focusPane(m.workspace.order()[1])`);
  await sleep(300);
  check((await top(p)) === steady, "going between two tiles that are both in view is no step");
  await ws(p, `m.focusPane(m.workspace.order()[0])`);
  await sleep(300);
  await tap(p, ".pane:not(.focused) .head-close");
  check((await at(p)).tiles.join() === A && (await top(p)) === single, "closing the tile that was opened last by hand undoes its step", [await at(p), await top(p), single]);
  await back(p);
  await sleep(300);
  check((await at(p)).here === "new", "what was opened and closed by hand is over: Back goes on to what was before", await at(p));
  await p.close();

  p = await start("Back fold 2", 693, 769, true);
  await go(p, A);
  await go(p, B, `{ beside: true }`);
  // Opened last and still in view beside it: that is what Back closes, whichever of the two I touched since.
  await ws(p, `m.focusPane(m.workspace.order()[0])`);
  await sleep(300);
  await back(p);
  check((await at(p)).tiles.join() === A, "Back closes the tile that was opened last, seen beside the one in use", await at(p));
  await go(p, B, `{ beside: true }`);
  await go(p, D);
  await tap(p, ".pane.focused .head-close");
  check((await at(p)).tiles.join() === A, "the tile in use closes", await at(p));
  await back(p);
  const again = await at(p);
  check(again.here === D && again.tiles.includes(A), "Back brings the closed tile's chat back beside the other", again);
  await p.close();

  p = await start("Back fold 3", 693, 769, true);
  await go(p, A);
  const alone = await top(p);
  await go(p, C, `{ beside: true }`);
  check((await top(p)) !== alone && (await at(p)).tiles.length === 2, "a tile opened beside the chat is a step");
  await back(p);
  check((await at(p)).tiles.join() === A && (await top(p)) === alone, "Back closes the tile it opened", await at(p));
  await go(p, D, `{ beside: true }`);
  await p.eval(`document.querySelector('.pane.focused .composer textarea').focus()`);
  await p.type("half a thought");
  await back(p);
  const kept = await at(p);
  // The chat it was opened from stands right beside it. Back leads there and closes neither.
  check(kept.tiles.join() === `${A},${D}` && kept.here === A && (await p.eval(`[...document.querySelectorAll('.pane .composer textarea')].some((e) => e.value === 'half a thought')`)), "…but never one with words in its box: it stays, and so does the chat beside it, where Back leads to", kept);
  await back(p);
  const before = await at(p);
  check(before.tiles.join() === `new,${D}`, "…and the next one undoes the step before that", before);
  check(!p.errors.length, "no page errors (Fold)", p.errors);
  await p.close();

  // ── a tablet: the list stands beside the chat, and a finger picks in it ──
  console.log("— tablet");
  p = await start("Back tablet", 1316, 822, true);
  const begun = await top(p);
  const pick = async (id) => tap(p, ".sidebar .srow-main", await p.eval(`__mod('lib/store.ts').then((m) => m.state.sessions['${id}'].info.title)`));
  await pick(A);
  check((await at(p)).here === A && (await top(p)) !== begun, "tablet: a chat picked in the list beside is a step", await at(p));
  await pick(B);
  await tap(p, ".pane.focused .opts-btn");
  await p.waitFor(`document.querySelector('.tile-opts:not(.tile-opts-loading) .menu-item')`, 8000);
  await sleep(250);
  await back(p);
  check(!(await p.eval(`!!document.querySelector('.tile-opts')`)) && (await at(p)).here === B, "tablet: Back closes its menu, the chat stays", await at(p));
  await back(p);
  check((await at(p)).here === A, "tablet: …then the chat before is there", await at(p));
  await back(p);
  check((await at(p)).here === "new" && (await top(p)) === begun, "tablet: …then the first screen", await at(p));
  check(!p.errors.length, "no page errors (tablet)", p.errors);
  await p.close();

  // ── a computer: the same in a browser's window ──
  console.log("— computer");
  p = await start("Back computer", 1440, 900, false);
  await go(p, A);
  const home = await top(p);
  await go(p, B);
  await p.eval(`__mod('lib/ui.ts').then((m) => m.openSettings())`);
  await p.waitFor(`document.querySelector('.settings')`, 8000);
  await back(p);
  check(!(await p.eval(`!!document.querySelector('.settings')`)) && (await at(p)).here === B, "Back closes Settings first");
  await back(p);
  check((await at(p)).here === A && (await top(p)) === home, "…then the chat before is there", await at(p));
  // A small menu too: Back closes it, and the next press undoes the step.
  await go(p, B);
  await p.click(".pane.focused .opts-btn");
  await p.waitFor(`document.querySelector('.tile-opts')`, 8000);
  await sleep(200);
  await back(p);
  check(!(await p.eval(`!!document.querySelector('.tile-opts')`)) && (await at(p)).here === B, "with a mouse Back closes a small menu first as well", await at(p));
  await back(p);
  check((await at(p)).here === A, "…then the step is undone", await at(p));
  // Half a window shows two tiles: a mark or a key goes to the ones beside them, as a finger does.
  await go(p, B, `{ beside: true }`);
  await go(p, C, `{ beside: true }`);
  await p.viewport(720, 900, false, 1);
  await sleep(700);
  const beside = await top(p);
  await p.click(".topbar > .ws-dots button:first-child");
  await sleep(500);
  check((await at(p)).here === A && (await top(p)) === beside, "a tile's mark is no step", [await at(p), await top(p), beside]);
  await ws(p, `m.moveFocus('right'); m.moveFocus('right')`);
  await sleep(500);
  check((await at(p)).here === C && (await top(p)) === beside, "…nor is the key to the tile beside", [await at(p), await top(p), beside]);
  await back(p);
  check((await at(p)).tiles.join() === [A, B].join(), "…and Back closes the tile that was opened last", await at(p));
  await back(p);
  check((await at(p)).tiles.join() === A, "…then the one before it", await at(p));
  await p.viewport(1440, 900, false, 1);
  await sleep(500);
  // Another device's doing is no step of mine.
  const calm = await top(p);
  const other = await device();
  await other.viewport(1440, 900, false, 1);
  await signIn(other, "Another computer");
  await sleep(800);
  await ws(other, `m.openSession('${D}', { beside: true })`);
  await p.waitFor(`__mod('lib/workspace.ts').then((m) => m.workspace.order().length > 1)`, 8000).catch(() => {});
  await sleep(300);
  check((await at(p)).tiles.includes(D) && (await top(p)) === calm, "a tile another device opened is no step here", { at: await at(p), top: [await top(p), calm] });
  await other.close();
  // A new chat that becomes its chat with the first message is still the same place.
  await ws(p, `m.newChat({ beside: true })`);
  await sleep(400);
  const fresh = await top(p);
  await p.eval(`document.querySelector('.pane.focused .composer textarea').focus()`);
  await p.type("hello there");
  await p.key("Enter", "Enter", 0, 13);
  await p.waitFor(`__mod('lib/workspace.ts').then((m) => !!m.workspace.panes[m.workspace.focused()]?.content.sessionId)`, 8000);
  await sleep(400);
  check((await top(p)) === fresh, "the first message makes no step");
  check(!p.errors.length, "no page errors (computer)", p.errors);
  probe.close();
  await p.close();

  // A page in a frame that loads a second time (a visual that changed) puts itself into the browser's list, between ours.
  console.log("— loaded again");
  p = await start("Back again", 1440, 900, false);
  await go(p, B);
  await p.eval(`document.body.appendChild(document.createElement('iframe')).id = 'twice'`);
  // (With time between the two: loading again at once would only replace the first.)
  for (const n of [1, 2]) { await p.eval(`document.getElementById('twice').src = '/favicon.svg?${n}'`); await sleep(900); }
  await go(p, C);
  const had = await p.eval(`history.state?.pages ?? 0`);
  await p.reload(2500);
  const still = await p.waitFor(`document.querySelector('.workspace')`, 20000).then(() => true, () => false);
  check(had >= 2 && still, "loading the app again never leaves it", { had, still, url: await p.eval("location.href") });
  await p.close();
  finish();
});
