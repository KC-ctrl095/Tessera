// Tables: in a note a new column is seen at once, in an answer one that goes on to the side says so at its edge. And what
// a note's boxes and the "More" of each answer are called for somebody who hears the page.
import { SHOTS, check, device, finish, mock, readEarlier, run, signIn, sleep, wsClient } from "./cdp.mjs";

const NOTE = "| Seed | Bed |\n| --- | --- |\n| Tomato | Upper |\n| Lettuce | Lower |\n\n- [ ] Charger for the camera\n- [x] Hat\n\nThat is all.";
const WIDE = "| Plant | Bed | Sown | Planted out | First harvest | Water a day | Remarks |\n|---|---|---|---|---|---|---|\n| Tomato | Upper | March 3 | May 14 | July 20 | 2 liters | Needs a stake |\n| Lettuce | Lower | April 1 | April 28 | June 2 | 1 liter | Bolts in July |";
const SMALL = "| Bed | l |\n|---|---|\n| Upper | 22 |";

run(async () => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const probe = await wsClient("probe");
  const { session } = await mock("/__mock/draw-chat", { title: "Beds", turns: [{ q: "Which ones are there?", answer: `All of them:\n\n${WIDE}` }, { q: "And the water?", answer: `Not much:\n\n${SMALL}` }] });

  for (const [name, w, h, touch, theme, fs] of [["cover", 344, 882, true, "light", 22], ["phone", 412, 915, true, "dark", 14], ["tablet", 822, 1316, true, "light", 14], ["laptop", 1536, 864, false, "dark", 14]]) {
    const note = (await probe.rpc("save_note", { title: `Seeds ${name}`, content: NOTE })).result;
    const p = await device();
    await p.viewport(w, h, touch, touch ? 2 : 1);
    await signIn(p, `Tables ${name}`);
    await p.theme(theme);
    await p.eval(`__mod('lib/prefs.ts').then((m) => m.setPrefs('fontSize', ${fs}))`);
    await p.eval(`__mod('lib/notes.ts').then((m) => m.openNote('${note.id}'))`);
    await p.waitFor(`document.querySelector('.pane.focused .note-ed .cm-table')`);
    await sleep(500);
    const T = `document.querySelector('.pane.focused .cm-table')`;
    const press = async (js) => {
      const [x, y] = await p.eval(`(() => { const e = ${js}; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
      await (touch ? p.tap(x, y) : p.mouse(x, y));
      await sleep(350);
    };
    /** The table as it stands: upright lines, the cell being written in and whether it is all in view, the two buttons under it. */
    const table = () => p.eval(`(() => {
      const t = ${T}, see = t.getBoundingClientRect(), at = t.querySelector('.editing'), r = at?.getBoundingClientRect(), cell = t.querySelector('tr:last-child td + td');
      const add = [...t.querySelectorAll('.cm-table-add')].filter((b) => b.checkVisibility({ opacityProperty: true })).map((b) => { const r = b.getBoundingClientRect(); return { word: b.innerText.trim(), h: Math.round(r.height), left: Math.round(r.left), right: Math.round(r.right) }; });
      return { lines: getComputedStyle(cell).backgroundImage !== 'none', cols: t.querySelectorAll('th').length, at: at && [at.dataset.r, at.dataset.c].join(), whole: !!r && r.left >= see.left - 1 && r.right <= see.right + 1 && r.right <= innerWidth, add, right: Math.round(see.right) };
    })()`);
    const before = await table();
    await press(`${T}.querySelector('td[data-r="0"][data-c="1"]')`);
    const writing = await table();
    check(!before.lines && writing.lines, `${name}: upright lines stand between the columns while a cell is written in, and only then`, { before, writing });
    if (touch) {
      const [row, col] = writing.add;
      check(!before.add.length && row?.word === "Row" && col?.word === "Column" && row.h >= 44 && col.h >= 44 && row.right <= col.left + 1 && col.right <= writing.right + 1, `${name}: the two buttons under it say what they add, a finger high`, { before: before.add, add: writing.add });
    }
    for (let i = 1; i <= 3; i++) {
      // (With a mouse, the last column's own dots stand where the button is while one writes in that column.)
      if (!touch) await press(`${T}.querySelector('td[data-r="0"][data-c="0"]')`);
      await press(`${T}.querySelector('.cm-table-add-col')`);
      const t = await table();
      if (i === 3) await p.shot(`${SHOTS}/table-${name}-${theme}-new-column.png`);
      check(t.cols === 2 + i && t.at === `-1,${1 + i}` && t.whole, `${name}: new column ${i} is there, all of it on the screen, and its heading is written next`, t);
    }
    const boxes = await p.eval(`[...document.querySelectorAll('.pane.focused .cm-content .cm-task')].map((b) => b.getAttribute('aria-label'))`);
    check(boxes.length === 2 && /Charger for the camera/.test(boxes[0]) && /Hat/.test(boxes[1]), `${name}: each box is called like the line it stands in`, boxes);

    // ── in an answer ──
    await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession('${session.id}', { pane: m.workspace.focused() }))`);
    await p.waitFor(`document.querySelectorAll('.pane.focused .table-wrap').length === 2`, 15000);
    await readEarlier(p);
    const fade = (i, end) => p.eval(`(async () => { const w = document.querySelectorAll('.pane.focused .table-wrap')[${i}]; w.scrollIntoView({ block: 'center' }); w.scrollLeft = ${end ? "w.scrollWidth" : 0}; await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); return { goesOn: w.scrollWidth - w.clientWidth, fade: parseFloat(getComputedStyle(w).getPropertyValue('--goes-on')) || 0 }; })()`);
    const start = await fade(0), small = await fade(1);
    await fade(0);
    await sleep(200);
    await p.shot(`${SHOTS}/table-${name}-${theme}-answer.png`);
    const end = await fade(0, true);
    if (start.goesOn > 1) check(start.fade >= 24 && end.fade < 1, `${name}: a table that goes on fades at its edge until its end is seen`, { start, end });
    else check(start.fade < 1, `${name}: a table with room for all its columns has no fade`, start);
    check(small.goesOn <= 1 && small.fade < 1, `${name}: …nor has a small one`, small);
    const more = await p.eval(`[...document.querySelectorAll('.pane.focused .msg-more')].map((b) => b.getAttribute('aria-label'))`);
    check(more.length === 4 && new Set(more).size === 4 && more.every((t) => /^More for (the answer of (yesterday, )?\d|your message “)/.test(t)), `${name}: each "More" says of what`, more);
    check(!p.errors.length, `${name}: no page errors`, p.errors.slice(0, 3));
    await p.close();
  }
  finish();
});
