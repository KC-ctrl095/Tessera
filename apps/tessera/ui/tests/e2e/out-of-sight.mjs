// A tile out of sight (behind another one, on another page, in another mosaic) is left as it is: who read further up in it
// goes on there, and who stood at its end finds that with all that came meanwhile.
import { check, device, finish, mock, openLive, run, signIn, sleep, wsClient } from "./cdp.mjs";

const SIZES = {
  laptop: [1440, 900, false, 1], tablet: [1316, 822, true, 2.25], fold: [693, 769, true, 2], phone: [412, 915, true, 2.625], cover: [344, 882, true, 2.625],
};
const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then((m) => { ${js} })`);
const text = (name) => Array.from({ length: 16 }, (_, i) => `${name}.${i + 1} The lower bed gets water from three places at once, and the drainage was planned for one of them. The hose is long enough for the rest.`).join("\n\n");
const turns = Array.from({ length: 6 }, (_, i) => ({ q: `Question ${i + 1}?`, answer: text(`Part ${i + 1}`) }));

/** The chat in tile `id`: the first line in its view and how far down that is, how far the end is, and the way back there. */
const place = (p, id) => p.eval(`(() => {
  const pane = document.querySelector('[data-pane-id="${id}"]'), t = pane.querySelector('.transcript'), top = t.getBoundingClientRect().top;
  const first = [...t.querySelectorAll('.md > p')].find((e) => e.getBoundingClientRect().bottom > top + 2);
  return { line: first.textContent.split(' The ')[0], at: Math.round(first.getBoundingClientRect().top - top), gap: Math.round(t.scrollHeight - t.scrollTop - t.clientHeight), way: pane.querySelector('.jump-latest')?.textContent ?? null };
})()`);
const same = (a, b) => a.line === b.line && Math.abs(a.at - b.at) <= 1;
const atEnd = (x) => x.gap <= 1 && x.way === null;

run(async () => {
  const other = await wsClient("Another device");
  for (const name of (process.env.SIZES ?? "laptop,tablet,fold,phone,cover").split(",")) {
    const [w, h, touch, dpr] = SIZES[name], tiled = w >= 1100;
    await mock("/__mock/reset"); await mock("/__mock/mosaics/reset");
    const p = await device();
    await p.viewport(w, h, touch, dpr);
    await signIn(p, name);
    const chat = (await mock("/__mock/draw-chat", { title: "Garden", turns })).session.id, next = (await mock("/__mock/draw-chat", { title: "Roof", turns })).session.id, third = (await mock("/__mock/draw-chat", { title: "Shed", turns })).session.id;
    await ws(p, `return void m.openSession('${chat}')`);
    const id = await ws(p, `return m.workspace.focused()`);
    await p.waitFor(`document.querySelector('[data-pane-id="${id}"] .msg-assistant')`);
    for (const x of tiled ? [next] : [next, third]) await ws(p, `return void m.openSession('${x}', { beside: true })`);
    await ws(p, `m.focusPane('${id}')`);
    await sleep(900);

    // Out of sight and back: behind another tile, or on another page.
    const behind = tiled ? [`m.toggleMaximize(m.paneShowing('${next}'))`, `m.toggleMaximize(m.workspace.focused()); m.focusPane('${id}')`] : [`m.focusPane(m.paneShowing('${third}'))`, `m.focusPane('${id}')`];
    const mosaic = [`m.switchWorkspace(1)`, `m.switchWorkspace(0)`];
    const wide = `{ const r = document.querySelector('[data-pane-id="${id}"] .transcript').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; }`;
    const readUp = async (by = 1500) => {
      const [x, y] = await ws(p, wide);
      for (let i = 0; i < by / 300; i++) { await p.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY: -300 }); await sleep(60); }
      await sleep(500);
    };
    const toEnd = async () => {
      if (await p.eval(`!!document.querySelector('[data-pane-id="${id}"] .jump-latest')`)) await p.click(`[data-pane-id="${id}"] .jump-latest`);
      await p.waitFor(`(() => { const t = document.querySelector('[data-pane-id="${id}"] .transcript'); return t.scrollHeight - t.scrollTop - t.clientHeight <= 1 })()`);
      await sleep(250);
    };
    let n = 0;
    const answers = async () => {
      await other.rpc("mock_stream", { session_id: chat, prompt: "And now?", text: text(`News ${++n}`), chunk: [900, 1400], delay: [5, 20] });
      await p.waitFor(`__mod('lib/store.ts').then((m) => { const s = m.state.sessions['${chat}']; return s.info.status === 'idle' && JSON.stringify(s.entries.at(-1)).includes('News ${n}.16'); })`, 15000);
      await sleep(150);
    };
    const away = async ([out, back], meanwhile) => { await ws(p, out); await sleep(500); await meanwhile?.(); await ws(p, back); await sleep(600); };

    for (const [way, how] of [[tiled ? "behind another tile" : "on another page", behind], ["in another mosaic", mosaic]]) {
      await toEnd();
      await readUp();
      const read = await place(p, id);
      check(read.gap > 700 && read.way === "Latest", `${name}: one reads further up, and the way back is there`, read);
      await away(how);
      const now = await place(p, id);
      check(same(read, now) && now.way === "Latest", `${name}: ${way} for a moment, the same line is where it was`, [read, now]);
      await away(how, answers);
      const news = await place(p, id);
      check(same(read, news) && news.way === "1 new message", `${name}: …also when an answer came meanwhile, and the way back says so`, [read, news]);
      await toEnd();
      check(atEnd(await place(p, id)), `${name}: …which leads to it`, await place(p, id));
      await away(how, answers);
      const end = await place(p, id);
      check(atEnd(end), `${name}: who stood at the end is there again, with the answer that came while it was ${way}`, end);
    }

    // Opened by its name: for what is new in it, else it is where it was left.
    // (Where a tile stood in front of the others it comes there itself.)
    const named = [behind[0], `m.openSession('${chat}')`], together = () => tiled && ws(p, `m.toggleMaximize('${id}')`);
    await readUp();
    let read = await place(p, id);
    await away(named);
    check(same(read, await place(p, id)), `${name}: opened by its name with nothing new, it is where one read`, [read, await place(p, id)]);
    await together();
    await away(named, answers);
    check(atEnd(await place(p, id)), `${name}: opened by its name after an answer came, it shows that`, await place(p, id));
    await together();
    await sleep(500);

    // An answer longer than the view, held at its first line.
    await answers();
    read = await place(p, id);
    check(read.line === `News ${n}.1` && read.way === "Latest", `${name}: a long answer stands at its first line`, read);
    await away(behind);
    check(same(read, await place(p, id)) && (await place(p, id)).way === "Latest", `${name}: …and does so when the chat is back in view`, [read, await place(p, id)]);
    await toEnd();

    // The window has another size as it comes back: the same line is the first one.
    await readUp();
    read = await place(p, id);
    await away(behind, () => p.viewport(name === "fold" ? 344 : w, name === "fold" ? 882 : h - 160, touch, dpr));
    check(same(read, await place(p, id)), `${name}: …also when the window has another size meanwhile`, [read, await place(p, id)]);
    await p.viewport(w, h, touch, dpr);
    await sleep(500);
    await ws(p, `m.focusPane('${id}')`);

    // All pages at a glance, and back.
    if (!tiled) {
      const shown = (on) => p.eval(`__mod('lib/ui.ts').then((m) => m.setOverviewOpen(${on}))`);
      await toEnd();
      await readUp();
      read = await place(p, id);
      await shown(true);
      await p.waitFor(`document.querySelector('.overview, .mosaic-overview, [class*=overview]')`);
      await sleep(400);
      await shown(false);
      await sleep(500);
      check(same(read, await place(p, id)), `${name}: a look at all mosaics, and one reads on`, [read, await place(p, id)]);
    }
    await toEnd();

    // A turn at work, opened, one reads in its steps. It ends while the chat is out of sight: the step is still there.
    const wall = (phase, more = {}) => mock("/__mock/live-wall", { phase, ...more });
    const work = (await wall("seed", { id: `ses_sight_${name}`, steps: 40, notes: 1, history: 8 })).id;
    await ws(p, `return void m.openSession('${work}', { pane: '${id}' })`);
    check(await openLive(p, `[data-pane-id="${id}"]`), `${name}: a turn at work opens`);
    await sleep(400);
    await p.click(`[data-pane-id="${id}"] .work-earlier button`);
    await p.waitFor(`document.querySelectorAll('[data-pane-id="${id}"] .work-step').length > 30`);
    await readUp(300);
    const step = () => p.eval(`(() => {
      const t = document.querySelector('[data-pane-id="${id}"] .transcript'), top = t.getBoundingClientRect().top, all = [...t.querySelectorAll('.work-step')], n = all.findIndex((e) => e.getBoundingClientRect().top > top);
      return all[n] ? [n, all[n].textContent.slice(0, 60), Math.round(all[n].getBoundingClientRect().top - top)] : null;
    })()`);
    const at = await step();
    check(at?.[2] < 120, `${name}: …and one reads in its steps`, at);
    await away(behind, async () => { await wall("answer", { text: text("Done") }); await wall("finish"); await p.waitFor(`__mod('lib/store.ts').then((m) => m.state.sessions['${work}'].info.status === 'idle')`); await sleep(300); });
    const after = await step();
    check(!!after && at[1] === after[1] && Math.abs(at[2] - after[2]) <= 1, `${name}: the step one read in an opened turn is where it was, though the turn ended meanwhile`, [at, after]);
    check(!p.errors.length, `${name}: no page errors`, p.errors);
    await p.close();
  }
  other.close();
  finish();
});
