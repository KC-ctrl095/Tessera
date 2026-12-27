// An ordinary start shows a chat: what draws a note's card, the list of notes and an empty space to fill comes when it is
// shown, or once the page is at rest. Its place stands at once, in its final size: nothing moves when it arrives. A
// sidebar left on the notes, or a tile with a note, starts as it was left. Without a network, what a chat shows is there.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const PANE = ".pane.focused .transcript";
const LATE = /\/(NoteCard|NotesList|AssistTile|FileCard|NoteTile)\.tsx/;
/** The parts asked for so far. */
const asked = (list) => [...new Set(list.map((u) => u.match(LATE)?.[1]).filter(Boolean))].sort();
const PLAN = { tool: "note", args: { action: "create", title: "Watering plan", content: "Every two days." }, text: "Saved." };
const chat = (note, title) => mock("/__mock/draw-chat", { title, turns: [{ q: "Write it down.", steps: [{ ...PLAN, details: { note: { id: note, title: "Watering plan", action: "create", version: 1 } } }], answer: "It is in your notes.\n\nBeans need poles." }] });
const net = (p, offline) => p.send("Network.emulateNetworkConditions", { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
const open = (p, id) => p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession('${id}', { pane: m.workspace.focused() }))`);

/** A page that is signed in and starts once more; it finds no rest before \`rest()\`. */
async function start(tag, [w, h, touch, dpr], before, ready = ".pane.focused .composer textarea") {
  const p = await device(), requests = [];
  await p.viewport(w, h, touch, dpr);
  await signIn(p, `Late ${tag}`);
  await before?.(p);
  await p.send("Page.addScriptToEvaluateOnNewDocument", { source: `{ const real = window.requestIdleCallback.bind(window); window.__rest = []; window.requestIdleCallback = (f) => __rest.push(f);
    window.__goOn = () => { window.requestIdleCallback = real; __rest.splice(0).forEach((f) => real(f)); }; }` });
  p.on("Network.requestWillBeSent", (e) => requests.push(e.request.url));
  await p.send("Network.enable");
  await p.send("Network.setCacheDisabled", { cacheDisabled: true });
  await p.reload();
  await p.waitFor(`document.querySelector('${ready}') && __rest.length`, 20000);
  await sleep(500);
  return Object.assign(p, { requests, rest: () => p.eval("__goOn()") });
}

const DESK = [1440, 900, false, 1], PHONE = [412, 915, true, 2.625];

run(async () => {
  for (const [tag, screen] of [["desktop", DESK], ["phone", PHONE]]) {
    await mock("/__mock/reset");
    await mock("/__mock/mosaics/reset");
    let p = await start(`${tag} without notes`, screen);
    await p.rest();
    await sleep(1500);
    // (The list is part of the sidebar's other sections, which come at rest for everybody.)
    check(!asked(p.requests).some((x) => /NoteCard|NoteTile|FileCard/.test(x)), `${tag}: with no notes, what draws one is never fetched`, asked(p.requests));
    check(asked(p.requests).includes("AssistTile") === (tag === "desktop"), `${tag}: what fills an empty space ${tag === "desktop" ? "is there after the start" : "is left out, a phone has none"}`, asked(p.requests));
    await p.close();

    const probe = await wsClient("Late parts");
    const note = (await probe.rpc("save_note", { title: "Watering plan", content: "Every two days." })).result.id;
    p = await start(`${tag} with notes`, screen);
    check(!asked(p.requests).length, `${tag}: a start with a chat waits for none of these parts`, asked(p.requests));

    // The card: its place has its name and its size before the part is there.
    let held = [];
    p.on("Fetch.requestPaused", (e) => held.push(e.requestId));
    const hold = (part) => p.send("Fetch.enable", { patterns: [{ urlPattern: `*/${part}.tsx*`, requestStage: "Request" }] });
    const go = async () => { for (const id of held.splice(0)) await p.send("Fetch.continueRequest", { requestId: id }); await p.send("Fetch.disable"); };
    await hold("FileCard");
    const first = await chat(note, "The first");
    await open(p, first.session.id);
    await p.waitFor(`document.querySelector('${PANE} .msg-assistant')?.textContent.includes('Beans need poles')`, 15000);
    await sleep(500);
    const place = (sel) => p.eval(`(() => { const e = document.querySelector('${PANE} ${sel}'), r = e?.getBoundingClientRect(), after = [...document.querySelectorAll('${PANE} .msg-assistant p')].find((x) => x.textContent.startsWith('It is in')); return r && { x: r.x, y: r.y, w: r.width, h: r.height, name: e.querySelector('.shared-file-name, .board-card-title')?.textContent, after: after.getBoundingClientRect().y }; })()`);
    const was = await place(".shared-file.tool-file");
    check(held.length && was?.name === "Watering plan", `${tag}: a note's card has its place and its name at once`, { held: held.length, was });
    await p.shot(`${SHOTS}/parts-late-${tag}-card-place.png`);
    await p.eval(`(() => { window.__tops = []; const line = [...document.querySelectorAll('${PANE} .msg-assistant p')].find((x) => x.textContent.startsWith('It is in')); __paints(() => { __tops.push(line.getBoundingClientRect().y); return window.__enough; }); })()`);
    await go();
    await p.waitFor(`document.querySelector('${PANE} .note-card')`, 15000);
    await sleep(500);
    const now = await place(".note-card"), tops = await p.eval("(window.__enough = true, __tops)");
    check(was && now?.name === was.name && ["x", "y", "w", "h", "after"].every((k) => Math.abs(now[k] - was[k]) <= 1), `${tag}: the card takes just that place`, { was, now });
    check(was && tops.length > 2 && tops.every((y) => Math.abs(y - was.after) <= 1), `${tag}: …and nothing below it moves on the way`, { frames: tops.length, most: Math.max(...tops.map((y) => Math.abs(y - (was?.after ?? 0)))) });
    await p.shot(`${SHOTS}/parts-late-${tag}-card.png`);
    if (tag === "desktop") {
      // An empty space a snapped tile leaves: its frame and its head stand at once.
      await hold("AssistTile");
      await p.eval(`__mod('lib/workspace.ts').then((m) => m.snapToRegion(m.workspace.focused(), 'left'))`);
      await p.waitFor(`document.querySelector('.assist-tile') && document.querySelectorAll('.pane').length === 2`, 5000).catch(() => {});
      await sleep(600);
      const room = () => p.eval(`(() => { const r = (e) => { const b = e?.getBoundingClientRect(); return b && [b.x, b.y, b.width, b.height].map((x) => Math.round(x * 10) / 10); }; return { tiles: [...document.querySelectorAll('.pane')].map(r), space: r(document.querySelector('.assist-tile')), head: r(document.querySelector('.assist-tile .pane-head')), says: document.querySelector('.assist-tile')?.innerText.trim() }; })()`);
      const empty = await room();
      check(held.length && empty.space?.[2] > 300 && empty.head?.[3] > 20 && !empty.says, `${tag}: an empty space has its frame and head at once`, { held: held.length, empty });
      await p.shot(`${SHOTS}/parts-late-space-place.png`);
      await go();
      await p.waitFor(`document.querySelector('.assist-tile .assist-btn')`, 15000);
      await sleep(400);
      const full = await room();
      check(JSON.stringify([full.tiles, full.space, full.head]) === JSON.stringify([empty.tiles, empty.space, empty.head]) && /New chat/.test(full.says), `${tag}: …and what could fill it comes into just that`, { empty, full });
      await p.shot(`${SHOTS}/parts-late-space.png`);
    }
    check(!p.errors.length, `${tag}: no page errors`, p.errors.slice(0, 4));
    await p.close();

    // A chat that has arrived, but was never looked at, before the network went.
    p = await start(`${tag} offline`, screen);
    const second = await chat(note, "The second");
    await p.waitFor(`__mod('lib/store.ts').then((m) => m.state.sessions['${second.session.id}'])`);
    await p.eval(`__mod('lib/store.ts').then((m) => m.loadSession('${second.session.id}', false))`);
    await p.rest();
    await p.waitFor(`performance.getEntriesByType('resource').some((e) => /\\/NoteTile\\.tsx/.test(e.name)) && performance.getEntriesByType('resource').some((e) => /\\/NoteCard\\.tsx/.test(e.name))`, 10000).catch(() => {});
    await sleep(700);
    await net(p, true);
    await mock("/__mock/drop?hard=1&for=60000");
    await p.waitFor(`__mod('lib/store.ts').then((m) => m.state.conn.state !== 'connected')`, 20000);
    await open(p, second.session.id);
    await sleep(900);
    const card = await p.eval(`(() => { const e = document.querySelector('${PANE} .note-card'); return e && { name: e.querySelector('.board-card-title').textContent, on: !e.disabled, seen: e.getClientRects().length > 0 }; })()`);
    check(card?.name === "Watering plan" && card.on && card.seen, `${tag}: opened without a network, a chat shows its note's card`, card);
    await p.eval(`document.querySelector('${PANE} .note-card')?.click()`);
    await p.waitFor(`document.querySelector('.note-tile')`, 4000).catch(() => {});
    await sleep(400);
    check(await p.eval(`document.querySelector('.note-tile')?.textContent.includes('Watering plan') || [...document.querySelectorAll('.note-tile input')].some((e) => e.value === 'Watering plan')`), `${tag}: …and it leads to the note`, await p.eval(`document.querySelector('.note-tile')?.innerText.slice(0, 200)`));
    await p.shot(`${SHOTS}/parts-late-${tag}-offline.png`);
    await mock("/__mock/drop?for=0");
    await p.close();

    // Left on a note, with the sidebar on the notes: both are there with the first load, without any rest.
    p = await start(`${tag} on a note`, screen, async (q) => {
      await q.eval(`localStorage.setItem('tessera.sidebar.tab', JSON.stringify('notes'))`);
      await q.eval(`__mod('lib/notes.ts').then((m) => m.openNote('${note}'))`);
      await q.waitFor(`document.querySelector('.note-tile .note-ed')`, 10000);
      await sleep(1500);
    }, ".note-tile .note-ed");
    check(await p.eval(`document.querySelector('.note-tile .note-ed').textContent.includes('Every two days')`), `${tag}: left on a note, it starts on the note`, asked(p.requests));
    if (tag === "desktop") check(await p.eval(`document.querySelector('.sidebar .notes-list')?.textContent.includes('Watering plan')`), `${tag}: …and a sidebar left on the notes lists them`, asked(p.requests));
    await p.close();
    probe.close();
  }
  finish();
});
