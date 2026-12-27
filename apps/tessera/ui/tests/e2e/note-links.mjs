// A link in a note: "Insert > Link…" asks where to (one field finds the other notes and takes an address), and a press
// on a link in a note being written offers Open, Change and Remove link. On phones and with a mouse.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const BOX = '[role="dialog"][aria-label="Link to"]';
const FIELD = `${BOX} input`;
const ROWS = `${BOX} .link-list button`;
const LONG = "Restaurants in Paris that are open on Sundays, with a garden";

run(async () => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const probe = await wsClient("probe");
  // (Two of the same millisecond have no order.)
  const save = async (title, content) => (await sleep(5), (await probe.rpc("save_note", { title, content })).result);
  const pack = await save("Packing list", "- passport");
  const signs = await save("C# [draft] | one", "Odd signs.");
  const trips = [(await save("Trip", "Two of one name.")).id, (await save("Trip", "The other of the two.")).id];
  for (const end of ["at home", "at the office"]) await save(`Things I always forget when I set up a new computer and then have to look up again ${end}`, "One.");
  await save(LONG, "Croissants.");

  for (const [name, w, h, touch, theme, fs] of [["cover", 344, 882, true, "dark", 22], ["phone", 412, 915, true, "light", 14], ["fold", 769, 693, true, "dark", 14], ["laptop", 1536, 864, false, "dark", 14]]) {
    const note = await save(`Weekend ${name}`, "See the tickets first.\n\nBring");
    const p = await device();
    await p.viewport(w, h, touch, touch ? 2 : 1);
    await signIn(p, `Links ${name}`);
    await p.theme(theme);
    await p.eval(`__mod('lib/prefs.ts').then(m => m.setPrefs('fontSize', ${fs}))`);
    await p.eval(`window.__opened = []; window.open = (u) => { window.__opened.push(u); return null; }`);
    await p.eval(`__mod('lib/notes.ts').then(m => m.openNote('${note.id}'))`);
    await p.waitFor(`document.querySelector('.pane.focused .note-ed .cm-content')`);
    await sleep(500);
    const V = `document.querySelector('.pane.focused .cm-content').cmTile.root.view`;
    const doc = () => p.eval(`${V}.state.doc.toString()`);
    const shown = () => p.eval(`document.querySelector('.pane.focused .cm-content').innerText`);
    const pick = (from, to = from) => p.eval(`(() => { const v = ${V}; v.focus(); v.dispatch({ selection: { anchor: ${from}, head: ${to} } }); })()`);
    const press = (x, y) => (touch ? p.tap(x, y) : p.mouse(x, y));
    const middle = (js) => p.eval(`(() => { const e = ${js}; if (!e) return null; e.scrollIntoView({ block: 'nearest', inline: 'nearest' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    const pressOn = async (js) => { const at = await middle(js); if (!at) throw new Error(`nothing at ${js}`); await press(...at); await sleep(300); };
    const link = (words) => `[...document.querySelectorAll('.pane.focused .cm-content :is([data-href], [data-wiki])')].find((e) => e.textContent.includes(${JSON.stringify(words)}))`;
    const item = (label) => `[...document.querySelectorAll('.menu-pop .menu-item')].find((e) => e.textContent.includes(${JSON.stringify(label)}))`;
    const items = () => p.eval(`[...document.querySelectorAll('.menu-pop .menu-item')].map((e) => e.innerText.trim())`);
    const rows = () => p.eval(`[...document.querySelectorAll('${ROWS}')].map((e) => e.innerText.trim())`);
    const type = async (text) => { await p.eval(`document.querySelector('${FIELD}').select()`); await p.type(text); await sleep(250); };
    /** Ask for a link the way it is done here: Insert in the format bar, or with keys. */
    const ask = async (marked = false) => {
      if (touch) {
        await p.waitFor(`document.querySelector('.pane.focused .nb-tool[data-tool="Insert"]')`);
        await pressOn(`document.querySelector('.pane.focused .nb-tool[data-tool="Insert"]')`);
        await pressOn(item("Link"));
      } else if (marked) await p.key("k", "KeyK", 2, 75);
      else {
        await p.type(" /link");
        await p.waitFor(`/^\\W*Link$/.test(document.querySelector('.cm-tooltip-autocomplete li')?.textContent)`, 4000).catch(() => {});
        await sleep(250);
        await p.key("Enter", "Enter", 0, 13);
      }
      await p.waitFor(`document.querySelector('${FIELD}')`, 4000).catch(() => {});
      await sleep(250);
    };

    // ── a new link, to a note ──
    const text = await doc();
    await pick(text.length);
    await ask();
    check((await doc()).trimEnd() === text && (await p.eval(`document.activeElement === document.querySelector('${FIELD}')`)), `${name}: Link asks where to, and writes nothing before that`, await doc());
    const all = await rows();
    check(all.filter((t) => !t.startsWith("Weekend"))[0] === LONG && all.includes("Packing list") && !all.some((t) => t.includes("Weekend " + name)), `${name}: the other notes stand there, the newest first, not this one`, all);
    check(await p.eval(`[...document.querySelectorAll('${ROWS} .link-name')].every((e) => e.scrollWidth <= e.clientWidth && e.scrollHeight <= e.clientHeight + 1)`), `${name}: a long title is there whole`);
    if (touch) check(await p.eval(`[...document.querySelectorAll('${ROWS}')].every((e) => e.offsetHeight >= 44)`), `${name}: each is as tall as a finger needs`);
    await p.shot(`${SHOTS}/note-link-${name}-${theme}-ask.png`);
    const box = await p.eval(`JSON.stringify(document.querySelector('${BOX}').getBoundingClientRect())`);
    await type("pack");
    check((await rows()).join() === "Packing list" && (await p.eval(`JSON.stringify(document.querySelector('${BOX}').getBoundingClientRect())`)) === box, `${name}: what is typed finds a note by its name, and the box stays as it is`, await rows());
    await p.key("Enter", "Enter", 0, 13);
    await p.waitFor(`!document.querySelector('${BOX}')`, 4000).catch(() => {});
    await sleep(250);
    check((await doc()) === `${text} [[Packing list]]` && (await shown()).trimEnd().endsWith("Bring Packing list"), `${name}: Enter links it, apart from the word before`, await doc());
    await p.type(" and");
    check((await doc()).endsWith("[[Packing list]] and"), `${name}: …and one writes on behind it`, (await doc()).slice(-30));

    // ── marked words, and an address ──
    const at = text.indexOf("tickets");
    await pick(at, at + "tickets".length);
    await ask(true);
    await type("example.org/a (1)");
    check((await rows()).length === 0, `${name}: words that are no address are not taken for one`, await rows());
    await type("example.org/tickets");
    check((await rows()).join() === "example.org/tickets", `${name}: an address is offered as one`, await rows());
    await p.shot(`${SHOTS}/note-link-${name}-${theme}-address.png`);
    await pressOn(`document.querySelector('${ROWS}')`);
    check((await doc()).startsWith("See the [tickets](https://example.org/tickets) first.") && (await shown()).startsWith("See the tickets first."), `${name}: the marked words lead there, and only they are seen`, (await doc()).slice(0, 60));

    // ── a press on a link while writing ──
    await pressOn(link("tickets"));
    check((await items()).join() === "Open,Change…,Remove link" && !(await p.eval(`window.__opened.length`)), `${name}: a press on a link offers Open, Change and Remove link`, [await items(), await p.eval(`window.__opened`)]);
    await p.shot(`${SHOTS}/note-link-${name}-${theme}-menu.png`);
    await pressOn(item("Open"));
    check((await p.eval(`window.__opened.join()`)) === "https://example.org/tickets", `${name}: Open opens it`, await p.eval(`window.__opened`));
    await pick(0);
    await pressOn(link("tickets"));
    await pressOn(item("Change"));
    await p.waitFor(`document.querySelector('${FIELD}')`, 4000).catch(() => {});
    await sleep(250);
    check((await p.eval(`(() => { const f = document.querySelector('${FIELD}'); return [f.value, f.selectionStart, f.selectionEnd].join() })()`)) === "https://example.org/tickets,0,27", `${name}: Change has the address, ready to be typed over`, await p.eval(`document.querySelector('${FIELD}')?.value`));
    await type("restaurants par");
    await pressOn(`document.querySelector('${ROWS}')`);
    check((await doc()).startsWith(`See the [[${LONG}|tickets]] first.`) && (await shown()).startsWith("See the tickets first."), `${name}: …the words stay when it goes to a note instead`, (await doc()).slice(0, 90));
    await pressOn(link("tickets"));
    await pressOn(item("Remove link"));
    check((await doc()).startsWith("See the tickets first."), `${name}: Remove link leaves the words`, (await doc()).slice(0, 40));

    // ── left without choosing, two notes of one name, a title with signs of its own ──
    const before = await doc();
    await pressOn(link("Packing list"));
    await pressOn(item("Change"));
    await p.waitFor(`document.querySelector('${FIELD}')`, 4000).catch(() => {});
    await sleep(250);
    await p.click(`${BOX} .modal-close`);
    await sleep(300);
    check((await doc()) === before && (await p.eval(`!document.querySelector('${BOX}') && ${V}.state.selection.main.empty`)), `${name}: closed without choosing, all is as it was`, await doc());
    await pick(before.length);
    await ask();
    await type("trip");
    check((await rows()).join() === "Trip,Trip", `${name}: two notes of one name are both there`, await rows());
    await pressOn(`document.querySelectorAll('${ROWS}')[1]`);
    // (A title leads to one of them: the other is linked as itself.)
    const led = await p.eval(`__mod('lib/noteView.ts').then((m) => m.findNote('Trip').id)`), other = trips.find((id) => id !== led);
    check((await doc()) === `${before} [[${other}|Trip]]`, `${name}: …and the one a title doesn't lead to is linked as itself`, (await doc()).slice(-40));
    await ask();
    await type("c# draft");
    await pressOn(`document.querySelector('${ROWS}')`);
    check((await doc()).endsWith(`[[${other}|Trip]] [[${signs.id}|C draft one]]`) && !(await p.eval(`!!document.querySelector('.pane.focused .cm-wiki-new')`)), `${name}: a title with signs of its own is found too`, (await doc()).slice(-80));

    // ── "[[" while writing ──
    await pick((await doc()).length);
    await p.type(" [[things");
    await p.waitFor(`document.querySelectorAll('.cm-tooltip-autocomplete li').length === 2`, 4000).catch(() => {});
    await sleep(300);
    const offered = await p.eval(`(() => { const list = document.querySelector('.cm-tooltip-autocomplete'), box = (e) => e.getBoundingClientRect(), tile = box(list.closest('.pane')), at = box(list);
      return { list: [at.left, at.right].map(Math.round), tile: [tile.left, tile.right].map(Math.round), names: [...list.querySelectorAll('li')].map((li) => { const l = li.querySelector('.cm-completionLabel'); return { end: l.textContent.slice(-10), whole: box(l).right <= Math.min(box(li).right, tile.right) && l.scrollWidth <= l.clientWidth + 1 }; }) }; })()`);
    check(offered.list[0] > offered.tile[0] && offered.list[1] < offered.tile[1], `${name}: the notes offered after [[ stand within the tile`, offered);
    check(offered.names.length === 2 && offered.names.every((n) => n.whole), `${name}: two long names that differ at their end are there whole`, offered);
    await p.shot(`${SHOTS}/note-link-${name}-${theme}-typed.png`);
    await p.key("Escape", "Escape", 0, 27);

    // ── only read ──
    await p.eval(`document.activeElement.blur()`);
    await sleep(400);
    await pressOn(link("Packing list"));
    await sleep(500);
    check((await p.eval(`__mod('lib/workspace.ts').then(m => m.workspace.panes[m.workspace.focused()].content.noteId)`)) === pack.id, `${name}: in a note that is only read, a press opens it`);
    check(!p.errors.length, `${name}: no page errors`, p.errors.slice(0, 3));
    await p.close();
  }
  finish();
});
