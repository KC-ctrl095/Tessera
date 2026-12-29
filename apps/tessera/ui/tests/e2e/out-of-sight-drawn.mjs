// What is out of sight isn't laid out and drawn: behind the tile in front, and in a row of pages all but those a finger can
// bring at any moment (one of these at work: as soon as the row moves). And whatever comes into view, it is there in the very
// first picture of it, with nothing that comes and goes again.
import { check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const SIZES = {
  laptop: [1440, 900, false, 1], tablet: [1316, 822, true, 2.25], fold: [693, 769, true, 2], phone: [412, 915, true, 2.625], cover: [344, 882, true, 2.625],
};
const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then((m) => { ${js} })`);
const text = (name) => Array.from({ length: 16 }, (_, i) => `${name}.${i + 1} The lower bed gets water from three places at once, and the drainage was planned for one of them. The hose is long enough for the rest.`).join("\n\n");
const turns = Array.from({ length: 4 }, (_, i) => ({ q: `Question ${i + 1}?`, answer: text(`Part ${i + 1}`) }));
const story = [{ type: "text", text: "tell me a long story about the garden" }];

/** By tile, from the left: whether it is drawn, and whether any of it is in view. */
const tiles = (p) => p.eval(`__mod('lib/workspace.ts').then((m) => {
  const area = document.querySelector('.workspace').getBoundingClientRect();
  return m.workspace.order().map((id) => { const e = document.querySelector('[data-pane-id="' + id + '"]'), r = e.getBoundingClientRect(); return { drawn: e.firstElementChild.checkVisibility(), seen: getComputedStyle(e).visibility !== 'hidden' && r.right > area.left + 1 && r.left < area.right - 1 }; });
})`);
const marks = (all, key) => all.map((t) => (t[key] ? 1 : 0)).join("");
/** Every picture that is painted meanwhile: is a tile in view that isn't drawn, is a line over a message box there that goes again? */
const pictures = async (p, act, ms = 800) => {
  await p.eval(`(() => {
    const seen = window.__seen = { pictures: 0, empty: [], lines: 0 }, area = document.querySelector('.workspace').getBoundingClientRect(); let on = true;
    window.__enough = () => { on = false; return seen; };
    __paints(() => {
      if (!on) return true;
      seen.pictures++;
      for (const e of document.querySelectorAll('.ws-track > .pane')) {
        const r = e.getBoundingClientRect();
        if (r.right < area.left + 1 || r.left > area.right - 1 || getComputedStyle(e).visibility === 'hidden') continue;
        if (!e.firstElementChild?.checkVisibility()) seen.empty.push(Math.round(r.left));
        else if (e.querySelector('.activity')) seen.lines++;
      }
    });
  })()`);
  await act();
  await sleep(ms);
  return p.eval("window.__enough()");
};

run(async () => {
  const other = await wsClient("Another device");
  for (const name of (process.env.SIZES ?? "laptop,tablet,fold,phone,cover").split(",")) {
    const [w, h, touch, dpr] = SIZES[name], tiled = w >= 1100;
    await mock("/__mock/reset"); await mock("/__mock/mosaics/reset");
    const p = await device();
    await p.viewport(w, h, touch, dpr);
    await signIn(p, name);
    const chats = [];
    for (let i = 0; i < 6; i++) chats.push((await mock("/__mock/draw-chat", { title: `Garden ${i + 1}`, turns })).session.id);
    for (const id of tiled ? chats.slice(0, 4) : chats) { await ws(p, `return void m.openSession('${id}', { beside: true })`); await sleep(400); }
    if (tiled) await ws(p, `if (m.workspace.maximized()) m.toggleMaximize(m.workspace.maximized())`);
    const order = await ws(p, `return m.workspace.order()`), at = (i) => `m.focusPane('${order[i]}')`;
    const is = (id, status) => p.waitFor(`__mod('lib/store.ts').then((m) => m.state.sessions['${id}'].info.status === '${status}')`, 60000);
    const chatIn = (i) => ws(p, `return m.workspace.panes['${order[i]}'].content.sessionId`);
    const stroke = async (dx) => {
      const y = h / 2;
      let x = dx < 0 ? w * 0.8 : w * 0.2;
      await p.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      for (let i = 0; i < 8; i++) { x += dx / 8; await p.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y }] }); await sleep(12); }
      await p.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    };
    const still = (seen) => seen.pictures > 5 && !seen.empty.length;

    if (tiled) {
      const front = (i) => `m.toggleMaximize('${order[i]}')`;
      await sleep(900);
      let now = await tiles(p);
      check(marks(now, "drawn") === "1111", `${name}: tiles side by side are drawn`, now);
      let seen = await pictures(p, () => ws(p, front(0)));
      check(still(seen), `${name}: one comes in front, and the others are there until it has covered them`, seen);
      now = await tiles(p);
      check(marks(now, "drawn") === "1000", `${name}: behind it nothing is laid out and drawn`, now);
      seen = await pictures(p, () => ws(p, at(2)));
      check(still(seen) && marks(await tiles(p), "drawn") === "0010", `${name}: another one takes its place, drawn from its first picture on`, [seen, await tiles(p)]);
      seen = await pictures(p, () => ws(p, front(2)));
      check(still(seen) && marks(await tiles(p), "drawn") === "1111", `${name}: it goes back among the others, and they are there at once`, [seen, await tiles(p)]);
    } else {
      // The pages in view and one on each side.
      const beside = (all) => all.map((_, i) => ([i - 1, i, i + 1].some((n) => all[n]?.seen) ? 1 : 0)).join("");
      await ws(p, at(2));
      await sleep(1100);
      let now = await tiles(p);
      check(marks(now, "seen").replaceAll("0", "").length === (name === "fold" ? 2 : 1) && marks(now, "drawn") === beside(now), `${name}: a page that stands still is drawn, and what a finger can bring; what is further on isn't`, now);
      const next = marks(now, "seen").lastIndexOf("1") + 1, id = await chatIn(next);
      await other.rpc("send", { session_id: id, content: story });
      await is(id, "running");
      await sleep(400);
      now = await tiles(p);
      check(!now[next].drawn && now[next - 1].drawn, `${name}: the one beside it isn't while its chat is at work`, now);
      let seen = await pictures(p, () => stroke(-w * 0.6));
      check(still(seen), `${name}: …and is there from the first picture of a stroke that brings it`, seen);
      await ws(p, at(2));
      await is(id, "idle");
      await sleep(1100);
      now = await tiles(p);
      check(marks(now, "drawn") === beside(now) && now[next].drawn, `${name}: once that has done its work it is drawn again`, now);
      for (const [what, act] of [
        ["to a page far away", () => ws(p, at(5))],
        ["a press on the first page, and a stroke at once", async () => { await ws(p, at(0)); await sleep(30); await stroke(-w * 0.55); }],
        ["to the last, and back before it is there", async () => { await ws(p, at(5)); await sleep(70); await ws(p, at(0)); }],
      ]) {
        seen = await pictures(p, act);
        check(still(seen), `${name}: ${what}: all that passes by is there`, seen);
      }
      // Held by its name and carried to the side: the pages turn under it.
      await ws(p, at(0));
      await sleep(900);
      const [x, y] = await p.eval(`(() => { const r = document.querySelector('[data-pane-id="${order[0]}"] .pane-head').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
      let carried;
      seen = await pictures(p, async () => {
        const move = (type, x, y) => p.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
        await move("touchStart", x, y);
        await sleep(600);
        for (let i = 1; i <= 8; i++) { await move("touchMove", x + ((w - 12 - x) * i) / 8, y + 20 * i); await sleep(20); }
        await sleep(2700);
        carried = await p.eval(`document.querySelector('.pane.lifted')?.firstElementChild.checkVisibility()`);
        await move("touchMove", w / 2, h / 2);
        await sleep(200);
        await move("touchEnd");
      });
      check(carried === true && still(seen), `${name}: a tile carried over several pages stays in the hand`, [carried, seen]);
    }

    // What was selected in a chat is so when it is back. (With a mouse the keyboard goes to the other tile's message box, and the selection with it.)
    const [out, back] = tiled ? [`m.toggleMaximize('${order[3]}')`, `m.toggleMaximize('${order[3]}')`] : [at(5), at(0)];
    const here = `document.querySelector('[data-pane-id="${order[0]}"] .transcript')`;
    if (!tiled) { await ws(p, at(0)); await sleep(900); }
    const words = touch && await p.eval(`(() => { const e = [...${here}.querySelectorAll('.md > p')].at(-1); getSelection().selectAllChildren(e); return getSelection().toString(); })()`);
    await ws(p, out);
    await sleep(1300);
    await ws(p, back);
    await sleep(700);
    if (touch) check(words.length > 40 && (await p.eval("getSelection().toString()")) === words, `${name}: the words one selected are selected when the chat is back`, [words, await p.eval("getSelection().toString()")]);

    // At work, and its own line in the page says so: no other line says it for a blink as the chat comes back.
    const work = await chatIn(0);
    await other.rpc("send", { session_id: work, content: story });
    await is(work, "running");
    await sleep(700);
    await ws(p, out);
    await sleep(1500);
    const seen = await pictures(p, () => ws(p, back));
    check(still(seen) && !seen.lines, `${name}: a chat at work comes back, and nothing over its message box comes and goes`, seen);
    await is(work, "idle");
    check(!p.errors.length, `${name}: no page errors`, p.errors);
    await p.close();
  }
  other.close();
  finish();
});
