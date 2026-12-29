// A page an agent shows keeps what was entered in it while its tile is out of sight, and isn't drawn meanwhile. Three stay,
// the one that is out of sight the longest goes first (lib/keptPages.ts; for how long is in tests/kept-pages.test.mjs).
import { check, device, finish, inFrames, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const SIZES = { laptop: [1440, 900, false, 1], tablet: [1316, 822, true, 2.25], fold: [693, 769, true, 2], phone: [412, 915, true, 2.625], cover: [344, 882, true, 2.625] };
const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then((m) => { ${js} })`);
const page = (name) => `<h2>${name}</h2><input id="w"><script>let pictures = 0; (function next() { pictures++; requestAnimationFrame(next); })();</script>`;
const NAMES = ["Seeds", "Beds", "Water", "Tools", "Frost"];

run(async () => {
  const other = await wsClient("Another device");
  for (const name of (process.env.SIZES ?? "tablet,fold,phone").split(",")) {
    const [w, h, touch, dpr] = SIZES[name], tiled = w >= 1100;
    await mock("/__mock/reset"); await mock("/__mock/mosaics/reset");
    const p = await device();
    await p.viewport(w, h, touch, dpr);
    await signIn(p, name);
    const { boards } = await mock("/__mock/draw-chat", { title: "Garden", turns: [{ q: "Show me the garden.", steps: NAMES.map((title) => ({ show: title, title, html: page(title) })), answer: "Five pages." }] });
    for (const title of NAMES) { await ws(p, `return void m.openBoard('${boards[title]}', { beside: true })`); await p.waitFor(`document.querySelectorAll('.board-frame.ready iframe').length`); await sleep(400); }
    if (tiled) await ws(p, `if (m.workspace.maximized()) m.toggleMaximize(m.workspace.maximized())`);
    const pane = {};
    for (const title of NAMES) pane[title] = await ws(p, `return m.workspace.order().find((id) => m.workspace.panes[id].content.boardId === '${boards[title]}')`);
    /** What one of them says: null where there is none. */
    const says = async (title, expression) => (await inFrames(p, boards[title], expression))[0] ?? null;
    const write = (title, words) => says(title, `w.value = '${words}'`), written = (title) => says(title, "w.value");
    const there = async () => (await Promise.all(NAMES.map(async (t) => ((await written(t)) === null ? 0 : 1)))).join("");
    // (Its tile alone on the screen, or the page of the row it is on.)
    const see = async (title) => { await ws(p, tiled ? `m.focusPane('${pane[title]}'); if (m.workspace.maximized() !== '${pane[title]}') m.toggleMaximize('${pane[title]}')` : `m.focusPane('${pane[title]}')`); await sleep(300); await p.waitFor(`document.querySelector('[data-pane-id="${pane[title]}"] .board-frame.ready iframe')`); };

    await see("Seeds");
    await write("Seeds", "mint");
    await see("Water");
    await sleep(1600);
    check((await written("Seeds")) === "mint", `${name}: a page whose tile is out of sight has what was entered in it`, await written("Seeds"));
    if (name !== "fold") {
      const before = await says("Seeds", "pictures");
      await sleep(700);
      const more = (await says("Seeds", "pictures")) - before;
      check(before > 0 && more <= 2, `${name}: …and isn't drawn meanwhile`, [before, more]);
    }
    await see("Seeds");
    await sleep(300);
    check((await written("Seeds")) === "mint" && (await says("Seeds", "new Promise((done) => { const n = pictures; setTimeout(() => done(pictures > n), 300); })")), `${name}: back in view it is that same page, and moves again`, await written("Seeds"));
    await ws(p, "m.switchWorkspace(1)");
    await sleep(1600);
    check((await written("Seeds")) === "mint", `${name}: …also when another mosaic was there`, await written("Seeds"));
    await ws(p, "m.switchWorkspace(0)");
    await sleep(700);

    // Seen one after the other, each with something in it: the last three stay.
    for (const title of NAMES) { await see(title); await write(title, `of ${title}`); await sleep(1100); }
    const kept = await there();
    // (An unfolded phone shows two, and three wait.)
    check(kept === (name === "fold" ? "11111" : "01111"), `${name}: three stay out of sight, the one that was seen the longest ago went`, kept);
    check((await written("Beds")) === "of Beds", `${name}: …with what was entered in them`, await written("Beds"));

    await see("Tools");
    await sleep(900);
    check((await written("Tools")) === "of Tools" && (await there()) === kept, `${name}: the one in view and one that waits change places, and none has to go`, [await written("Tools"), await there()]);

    // The agent makes one anew while it is out of sight: it is the new one that comes.
    await other.rpc("mock_board_update", { id: boards.Water, html: page("Rain") });
    await sleep(1200);
    await see("Water");
    await sleep(500);
    check((await says("Water", "document.querySelector('h2').textContent + w.value")) === "Rain", `${name}: one the agent made anew meanwhile is the new one`, await says("Water", "document.querySelector('h2').textContent + w.value"));

    // As a card in a chat, with a picture under it: in another mosaic for longer than one that is scrolled past stays.
    if (name !== "fold") {
      const dot = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
      const chat = await mock("/__mock/draw-chat", { title: "Plan", turns: [{ q: "Show me the plan.", steps: [{ show: "plan", title: "Plan", html: page("Plan") }, { share: { name: "bed.png", mime: "image/png", data: dot, width: 320, height: 60 } }], answer: "Here it is." }] });
      await ws(p, `m.switchWorkspace(1); return void m.openSession('${chat.session.id}')`);
      const id = await ws(p, "return m.workspace.focused()"), picture = `document.querySelector('[data-pane-id="${id}"] .transcript img[src^="blob:"]')`;
      await p.waitFor(`document.querySelector('[data-pane-id="${id}"] .ivis-frame-box.ready iframe') && ${picture}`);
      // Pressed, as somebody does who writes there: one that was used goes after those that weren't.
      const inside = async (say) => (await inFrames(p, chat.boards.plan, say))[0];
      for (let i = 0; i < 8 && !(await inside("document.activeElement === w")); i++) {
        const at = await p.eval(`(() => { const r = document.querySelector('[data-pane-id="${id}"] .ivis-frame-box iframe').getBoundingClientRect(); return [r.x, r.y]; })()`), field = await inside("(() => { const r = w.getBoundingClientRect(); return [r.x + 20, r.y + r.height / 2]; })()");
        const [x, y] = [at[0] + field[0], at[1] + field[1]];
        if (touch) for (const [type, touchPoints] of [["touchStart", [{ x, y }]], ["touchEnd", []]]) await p.send("Input.dispatchTouchEvent", { type, touchPoints });
        else for (const type of ["mousePressed", "mouseReleased"]) await p.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
        await sleep(500);
      }
      check(await inside("document.activeElement === w"), `${name}: one writes in a page in a chat`);
      await inFrames(p, chat.boards.plan, "w.value = 'mint'");
      const other = await ws(p, `return m.openSession('${(await mock("/__mock/draw-chat", { title: "Roof", turns: [{ q: "One?", answer: "Yes." }] })).session.id}', { beside: true })`);
      await ws(p, tiled ? `m.focusPane('${other}'); if (!m.workspace.maximized()) m.toggleMaximize('${other}')` : `m.focusPane('${other}')`);
      await sleep(9500);
      const card = async () => (await inFrames(p, chat.boards.plan, "w.value"))[0] ?? null;
      check((await card()) === "mint" && (await p.eval(`!!${picture}`)), `${name}: a chat behind another one keeps the page in it as it is, and its pictures`, [await card(), await p.eval(`!!${picture}`)]);
      await ws(p, "m.switchWorkspace(0)");
      await sleep(9500);
      check((await card()) === "mint", `${name}: …and in a mosaic that is put away the page`, await card());
    }
    check(!p.errors.length, `${name}: no page errors`, p.errors);
    await p.close();
  }
  other.close();
  finish();
});
