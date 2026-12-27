// The heads of tiles that are narrow, or in which a state stands: the name with its arrow and the X, everything else in
// the menu behind the name (the full screen too); a model's name with its arrow or neither, never the arrow alone; the
// name on the edge of the text under it; every tile says what it is called, a note its title. And the folder a chat
// starts in is called the same where it is chosen, and stands there afterwards.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => { ${js} })`);
const A = "ses_2b7e91c04d5a", B = "ses_7a1c5e93b2d0", BOT = "ses_9e41b7d05c2a", ROOM = "ses_4b7d2e9a0c15";

const until = async (p, what, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    const v = await p.eval(what).catch(() => null);
    if (v) return v;
  }
  return null;
};
const working = (p, ids, title) =>
  p.eval(`(async () => {
    const s = await __mod('lib/store.ts');
    for (const id of ${JSON.stringify(ids)}) {
      const cur = s.state.sessions[id]?.info;
      if (cur) s.upsertSession({ ...JSON.parse(JSON.stringify(cur)), status: 'running'${title ? `, title: ${JSON.stringify(title)}` : ""} });
    }
    await new Promise((r) => setTimeout(r, 200));
  })()`);

/** What stands in every head on the screen, from left to right. */
const heads = (p) =>
  p.eval(`(() => {
    const on = (e) => !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden' && +getComputedStyle(e).opacity > 0.05;
    const textX = (e) => { const r = document.createRange(); r.selectNodeContents(e); return r.getClientRects()[0]?.left ?? null; };
    return [...document.querySelectorAll('.pane')].filter((x) => on(x) && x.getBoundingClientRect().right > 2 && x.getBoundingClientRect().left < innerWidth - 2).map((pane) => {
      const h = pane.querySelector('.pane-head'), box = pane.getBoundingClientRect(), name = h.querySelector('.title-text, .title-static, .wv-input');
      const chip = h.querySelector('.model-chip');
      // Its first lines of plain text.
      const text = [...pane.querySelectorAll('.transcript-inner .md p, .note-title')].find((e) => on(e) && e.textContent.trim());
      return {
        id: pane.dataset.paneId, w: Math.round(box.width), h: Math.round(h.getBoundingClientRect().height),
        name: name?.textContent || name?.value || '', cut: !!name && name.scrollWidth > name.clientWidth + 1, nameW: Math.round(name?.getBoundingClientRect().width ?? 0),
        arrow: on(h.querySelector('.title-chev')),
        buttons: [...h.querySelectorAll('button')].filter((e) => on(e) && !e.matches('.title-btn, .head-state')).map((e) => e.getAttribute('aria-label')),
        model: on(chip) ? { name: on(chip.querySelector('.model-chip-name')) ? chip.querySelector('.model-chip-name').getBoundingClientRect().width : 0, arrow: on(chip.querySelector('.chip-chev')) } : null,
        sub: on(h.querySelector('.model-sub')),
        state: on(h.querySelector('.head-state')) ? h.querySelector('.head-state').textContent : null,
        edge: name && text ? Math.round((textX(name) - textX(text)) * 10) / 10 : null,
        out: [...h.querySelectorAll('button, .title-text, .head-state')].filter(on).some((e) => { const r = e.getBoundingClientRect(); return r.left < box.left - 0.5 || r.right > box.right + 0.5 || r.top < box.top - 0.5; }),
      };
    });
  })()`);

run(async () => {
  for (const theme of ["dark", "light"]) {
    await mock("/__mock/reset");
    await mock("/__mock/mosaics/reset");
    const c = await wsClient("heads");
    const note = (await c.rpc("save_note", { title: "Plants to buy", content: "Two tomatoes, and basil for the balcony" })).result;

    console.log(`— four tiles on a tablet, ${theme}`);
    const t = await device();
    await t.viewport(1316, 822, true, 2);
    await signIn(t, `Tablet ${theme}`);
    await t.theme(theme);
    await ws(t, `m.openSession('${A}', { pane: m.workspace.focused() })`);
    await sleep(300);
    await ws(t, `m.openSession('${B}', { beside: true })`);
    await t.eval(`__mod('lib/notes.ts').then((m) => m.openNote('${note.id}'))`);
    await t.eval(`__mod('lib/fileOpen.ts').then((m) => m.openFileTile({ name: 'greenhouse-hours.py', text: 'open = 7\\nclose = 22\\n' }))`);
    await ws(t, `m.setLayoutKind('columns')`);
    await t.waitFor(`document.querySelector('.note-tile .note-title')?.value === 'Plants to buy' && document.querySelector('.file-tile .title-text, .file-tile .title-static')`, 8000);
    await working(t, [B]);
    await sleep(500);
    let at = await heads(t);
    check(at.length === 4 && at.every((h) => h.w < 420), "four tiles stand side by side", at.map((h) => h.w));
    check(at.every((h) => h.arrow && h.buttons.length === 1 && /^Close/.test(h.buttons[0]) && !h.model && !h.sub), "each head has the name with its arrow and the X, nothing else", at.map((h) => [h.name, h.arrow, h.buttons, h.model, h.sub]));
    check(at.every((h) => h.name) && at.some((h) => h.name === "Plants to buy") && at.some((h) => h.name === "greenhouse-hours.py" && !h.cut), "every one says what it is called, the note its title, and what fits is whole", at.map((h) => [h.name, h.cut, h.nameW]));
    check(at.every((h) => !h.cut || h.nameW > h.w * 0.6), "a name that is cut has most of the head", at.map((h) => [h.name, h.nameW, h.w]));
    check(at.filter((h) => h.state).length === 1 && at.every((h) => !h.out) && new Set(at.map((h) => h.h)).size === 1, "what a chat is doing stands under its name, inside a head as high as the others", at.map((h) => [h.name, h.state, h.h, h.out]));
    check(at.every((h) => h.edge === null || Math.abs(h.edge) <= 1), "a name stands on the edge of the text under it", at.map((h) => [h.name, h.edge]));
    await t.shot(`${SHOTS}/heads-tablet-${theme}.png`);

    const files = at.find((h) => h.name === "greenhouse-hours.py").id, chat = at.find((h) => h.state).id;
    for (const [id, what] of [[chat, "a chat"], [files, "a file"]]) {
      await t.eval(`document.querySelector('[data-pane-id="${id}"] .title-menu').click()`);
      await t.waitFor(`[...document.querySelectorAll('.menu-label')].some((e) => e.textContent === 'Full screen')`, 5000).catch(() => {});
      const rows = await t.eval(`[...document.querySelectorAll('.menu-label')].map((e) => e.textContent)`);
      check(rows.includes("Full screen") && (id !== chat || rows.includes("Model")), `${what}: the menu behind its name has the full screen${id === chat ? " and the model" : ""}`, rows);
      await t.eval(`[...document.querySelectorAll('.menu-label')].find((e) => e.textContent === 'Full screen')?.closest('.menu-item').click()`);
      await sleep(400);
      const full = (await heads(t)).filter((h) => h.w > 1000);
      check(full.length === 1 && full[0].id === id && full[0].buttons.includes("Exit full screen"), `…it fills the screen, and its head has the way back`, full);
      await t.eval(`document.querySelector('[data-pane-id="${id}"] .head-max')?.click()`);
      await sleep(400);
    }

    console.log(`— the folder a chat starts in, ${theme}`);
    await t.eval(`__mod('lib/bus.ts').then((m) => m.paneAction('${chat}', 'fast'))`);
    await t.waitFor(`[...document.querySelectorAll('.tile-opts .menu-label')].some((e) => e.textContent === 'Starting folder')`, 5000);
    await t.eval(`[...document.querySelectorAll('.tile-opts .menu-label')].find((e) => e.textContent === 'Starting folder').closest('.menu-item').click()`);
    await t.waitFor(`document.querySelector('.modal .dir-row, .modal [data-dir], .modal li button')`, 5000).catch(() => {});
    const asked = await t.eval(`document.querySelector('.modal h2, .modal .modal-title')?.textContent ?? null`);
    check(asked === "Starting folder", "the window that asks for it has the name of the button", asked);
    await t.shot(`${SHOTS}/heads-folder-${theme}.png`);
    await t.eval(`[...document.querySelectorAll('.modal button')].find((e) => /Use|Choose|Select/.test(e.textContent))?.click()`);
    const said = await until(t, `[...document.querySelectorAll('.tile-opts .menu-item')].find((e) => e.querySelector('.menu-label')?.textContent === 'Starting folder')?.querySelector('.opt-line-value').textContent`);
    const cwd = await t.eval(`__mod('lib/actions.ts').then((m) => m.paneSettings('${chat}').cwd)`);
    check(!!cwd && said === cwd.split("/").pop(), "chosen, one is back at that line, and the folder's name stands in it", { said, cwd });
    await t.shot(`${SHOTS}/heads-folder-chosen-${theme}.png`);
    check(!t.errors.length, `no page errors (tablet, ${theme})`, t.errors);
    await t.close();

    console.log(`— a state beside the name on a computer, ${theme}`);
    await mock("/__mock/mosaics/reset");
    const p = await device();
    await p.viewport(1440, 900);
    await signIn(p, `Computer ${theme}`);
    await p.theme(theme);
    await ws(p, `m.openSession('${A}', { pane: m.workspace.focused() })`);
    await sleep(300);
    await ws(p, `m.openSession('${BOT}', { beside: true })`);
    await sleep(500);
    const seen = [];
    for (const w of [1240, 1440, 1700, 1900, 2300]) {
      await p.viewport(w, 900);
      await sleep(300);
      const calm = await heads(p);
      await working(p, [A, BOT]);
      const busy = await heads(p);
      seen.push(...busy.map((h) => ({ w: h.w, model: h.model, sub: h.sub, state: !!h.state, out: h.out, edge: h.edge, calm: calm.find((x) => x.id === h.id)?.edge })));
      if (w === 1440) await p.shot(`${SHOTS}/heads-state-${theme}.png`);
      if (w === 1700) await p.shot(`${SHOTS}/heads-state-wide-${theme}.png`);
      await p.eval(`__mod('lib/store.ts').then((s) => { for (const id of ['${A}', '${BOT}']) { const cur = s.state.sessions[id]?.info; s.upsertSession({ ...JSON.parse(JSON.stringify(cur)), status: 'idle' }); } })`);
    }
    check(seen.length === 10 && seen.every((h) => h.state && !h.out && (!h.model || (h.model.arrow && h.model.name >= 40))), "the model stands there with its name and its arrow or not at all, at every width", seen);
    check(seen.some((h) => h.model) && seen.some((h) => !h.model), "…both happen", seen.map((h) => [h.w, !!h.model]));
    check(!p.errors.length, `no page errors (computer, ${theme})`, p.errors);
    await p.close();
    c.close();
  }
  finish();
});
