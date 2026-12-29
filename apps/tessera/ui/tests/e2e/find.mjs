// Finding (Ctrl+F): one bar for a chat, a note, a file, a terminal and a web page, in the place of the tile's header, where nothing can lie over
// it. Which hit of how many, every one of them marked, the one that one is at in view and standing out. In a chat also
// what is folded away: only what holds the hit opens, and closes again with the next. Escape and Back leave.
import path from "node:path";
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => { ${js} })`);
const CTRL = 2, SHIFT = 8;
const ctrlF = (p) => p.key("f", "KeyF", CTRL, 70);
/** The tile one is in: each has a bar and marks of its own. */
const TILE = `document.querySelector('.pane.focused')`;
const says = (p) => p.eval(`${TILE}.querySelector('.find-count')?.textContent ?? null`);
/** What is marked, and whether the one that stands out can be read where the page is. */
const marks = (p) => p.eval(`(() => {
  const here = (name) => [...(CSS.highlights.get(name) ?? [])].filter((r) => ${TILE}.contains(r.startContainer));
  const all = here('find'), now = here('find-at')[0];
  const box = now?.startContainer.parentElement.closest('.transcript, .file-md, .cm-scroller'), page = box?.getBoundingClientRect(), r = now?.getBoundingClientRect();
  // (The way back to the end of a chat lies over the end of what one sees of it.)
  const end = box?.parentElement.querySelector(':scope > .jump-latest')?.getBoundingClientRect().top ?? page?.bottom;
  return { n: all.length, words: [...new Set(all.map((x) => x.toString().toLowerCase()))], now: now?.toString() ?? null, seen: !!r && r.width > 0 && r.top >= page.top && r.bottom <= end, at: r && [Math.round(r.top), Math.round(r.bottom), Math.round(end)],
    step: now?.startContainer.parentElement.closest('.tool')?.querySelector('.tool-head').textContent ?? null };
})()`);
/** Where the bar stands, and what of it cannot be pressed. */
const bar = (p) => p.eval(`(() => {
  const pane = ${TILE}, b = pane.querySelector('.find-bar'), head = pane.querySelector('.pane-head').getBoundingClientRect(), r = b?.getBoundingClientRect();
  if (!b) return null;
  const covered = [...b.querySelectorAll('button, input')].filter((e) => e.offsetWidth && !b.contains(document.elementFromPoint(e.getBoundingClientRect().left + e.offsetWidth / 2, e.getBoundingClientRect().top + e.offsetHeight / 2))).map((e) => e.ariaLabel);
  return { inHead: Math.abs(r.top - head.top) < 1 && Math.abs(r.left - head.left) < 1 && Math.abs(r.width - head.width) < 1 && r.height <= head.height + 1, covered, small: [...b.querySelectorAll('button')].filter((e) => e.offsetWidth && e.offsetHeight < 44).length,
    out: [...b.querySelectorAll('button, .find-field')].some((e) => e.offsetWidth && e.getBoundingClientRect().right > r.right + 1) };
})()`);
const look = async (p, text) => {
  await p.eval(`(() => { const i = document.querySelector('.find-field input'); i.focus(); i.select(); })()`);
  await p.type(text);
  await sleep(450);
};
const where = (p) => p.eval(`(() => { const e = document.activeElement; return e?.closest('.find-bar') ? 'find' : e?.closest('.composer') ? 'box' : e?.closest('.cm-content') ? 'text' : e?.tagName; })()`);

run(async () => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const probe = await wsClient("probe");
  const p = await device();
  await p.viewport(1440, 900);
  await signIn(p, "Desktop");
  await ws(p, `m.openSession('ses_7d3a91e5c4b2', { pane: m.workspace.focused() })`);
  await p.waitFor(`document.querySelector('.transcript [data-seq]')`);
  await sleep(700);

  console.log("— a chat");
  await ctrlF(p);
  await p.waitFor(`document.querySelector('.find-bar')`);
  await sleep(150);
  let b = await bar(p);
  check(b?.inHead && !b.covered.length && !b.out, "Ctrl+F puts the bar where the tile's header is, and nothing lies over it", b);
  check((await where(p)) === "find", "…with the cursor in it", await where(p));
  const folded = "healthz_is_503";
  check(!(await p.eval(`document.querySelector('.transcript').textContent.includes('${folded}')`)) && !(await p.eval(`document.querySelectorAll('.tool.open, .thinking.open').length`)), "(a word that is folded away is not on the page)");
  await look(p, "healthz");
  const all = /^1 of (\d+)$/.exec(await says(p));
  let m = await marks(p);
  check(+all?.[1] > 3, "it says which hit of how many", await says(p));
  check(m.n > 0 && m.words.join() === "healthz" && m.now === "healthz" && m.seen, "every hit on the page is marked, the one that one is at stands out and is in view", m);
  await look(p, folded);
  m = await marks(p);
  check(/^1 of \d+$/.test(await says(p)) && m.now === folded && m.seen, "it finds what is folded away, and brings it into view", [await says(p), m]);
  const opened = () => p.eval(`[...document.querySelectorAll('.tool.open, .thinking.open')].map((e) => e.className + ' ' + /${folded}/i.test(e.textContent))`);
  check((await opened()).length === 1 && (await opened())[0].endsWith("true"), "only the step that holds it is open", await opened());
  const low = await p.eval(`(() => { const r = [...CSS.highlights.get('find-at')][0].getBoundingClientRect(), t = document.querySelector('.transcript').getBoundingClientRect(); return { x: t.left + 10, y: t.top + 200, by: r.bottom - (t.bottom - 32) }; })()`);
  await p.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: low.x, y: low.y, deltaX: 0, deltaY: low.by });
  await sleep(400);
  const under = await marks(p);
  await look(p, `${folded}_`);
  m = await marks(p);
  check(!under.seen && m.now === `${folded}_` && m.seen, "one that is under the way back to the end is brought up", [under, m]);
  await look(p, folded);
  const seen = new Set();
  const count = +/of (\d+)/.exec(await says(p))[1];
  for (let i = 0; i < count; i++) {
    seen.add(await says(p));
    const at = await marks(p);
    if (!(at.now === folded && at.seen && (await opened()).length <= 1)) check(false, "each hit is in view with only its own step open", [await says(p), at, await opened()]);
    await p.key("Enter", "Enter", 0, 13);
    await sleep(350);
  }
  check(seen.size === count && (await says(p)) === `1 of ${count}`, "Enter goes from one to the next further up, and begins again after the last", [...seen]);
  await p.key("Enter", "Enter", SHIFT, 13);
  await sleep(350);
  check((await says(p)) === `${count} of ${count}`, "Shift and Enter go the other way", await says(p));
  await look(p, "HEALTHZ_is");
  const any = await says(p);
  await p.click(".find-case");
  await sleep(300);
  check(/ of \d/.test(any) && (await says(p)) === "Not found" && !(await marks(p)).n, "capitals count when one says so, and what isn't there is said", [any, await says(p)]);
  await p.click(".find-case");
  await look(p, "health");
  const parts = +/of (\d+)/.exec(await says(p))[1];
  await p.click(".find-word");
  await sleep(300);
  const whole = +/of (\d+)/.exec(await says(p))?.[1];
  check(whole > 0 && whole < parts, "whole words only leave the others out", [parts, whole]);
  await p.click(".find-word");
  await p.key("Escape", "Escape", 0, 27);
  await sleep(250);
  check(!(await bar(p)) && !(await marks(p)).n && (await p.eval(`getComputedStyle(document.querySelector('.pane-head')).visibility`)) === "visible", "Escape leaves: the header is back, the marks are gone");
  check((await where(p)) === "box", "…and the cursor is in the message box", await where(p));
  await p.eval(`document.activeElement.blur()`);
  await ctrlF(p);
  await sleep(200);
  check((await where(p)) === "find" && (await p.eval(`(() => { const i = document.querySelector('.find-field input'); return i.value === 'health' && i.selectionEnd - i.selectionStart === 6; })()`)), "with the cursor nowhere it opens too, and what was looked for last is there to be typed over", await where(p));
  await p.click(".find-close");
  await sleep(200);
  check((await ws(p, `return m.workspace.order().length`)) === 1 && !(await bar(p)), "its X closes the bar, not the tile");
  // However it is written, but not what only looks like it.
  const shed = (await probe.rpc("create_session", { title: "Shed" })).result.id;
  await probe.rpc("send", { session_id: shed, content: [{ type: "text", text: "Das Rüstzeug hängt in der Hauptstrasse. Further, a furious wind." }], attachments: [] });
  await probe.rpc("abort", { session_id: shed });
  await ws(p, `m.openSession('${shed}', { pane: m.workspace.focused() })`);
  await p.waitFor(`document.querySelector('.pane.focused .transcript')?.textContent.includes('Rüstzeug')`);
  await sleep(500);
  await ctrlF(p);
  await sleep(200);
  for (const [typed, word] of [["ruestzeug", "rüstzeug"], ["Hauptstraße", "hauptstrasse"], ["haengt", "hängt"], ["fuer", ""]]) {
    await look(p, typed);
    m = await marks(p);
    check(m.words.join() === word, `"${typed}" finds ${word ? `"${word}"` : "nothing where it is not"}`, [await says(p), m]);
  }
  await p.click(".find-case");
  await sleep(300);
  await look(p, "ruestzeug");
  check(await says(p) === "Not found", "…and with capitals counting only what was typed", await says(p));
  await p.click(".find-case");
  await sleep(300);
  await p.click(".find-close");
  await sleep(200);

  console.log("— a hit of the search over all chats");
  const step = (command, description, text, details) => ["bash", { command, description }, undefined, { exit_code: 0, duration_ms: 2000, ...details }, text];
  const shelves = (at, words) => Array.from({ length: 400 }, (_, i) => (i === at ? words : `[${i + 1}/400] shelf ${i + 1} is full of seed trays`)).concat("[exit 0 · 2.0s]").join("\n");
  const seed = (id, title, ...calls) => mock("/__mock/live-wall", { phase: "seed", between: true, id, title, ask: "What is on the shelves?", turn: [{ calls }] }).then(() => mock("/__mock/live-wall", { phase: "finish", text: "Nothing is missing." }));
  await seed("ses_find_old", "Last year's shelves", step("make list", "List the shelves", shelves(20, "[21/400] a winch-handle, bent")));
  for (let i = 0; i < 62; i++) {
    await mock("/__mock/live-wall", { phase: "ask", text: `And shelf ${i + 1}?` });
    await mock("/__mock/live-wall", { phase: "finish", text: "It is full." });
  }
  await seed("ses_find_shelves", "Shelves", step("make list", "List the shelves", shelves(210, "[211/400] the spare crank-wheel")), step("make tidy", "Tidy up", "Moved the gooseneck\n[exit 0 · 2.0s]", { diff: "--- a/shelves.md\n+++ b/shelves.md\n@@ -1 +1 @@\n-one\n+two" }));
  /** Where a hit led: the word that stands out, its step, what the bar says, and the steps that are open. */
  const led = async (p) => {
    await p.waitFor(`${TILE}.querySelector('.find-bar')`, 4000).catch(() => {});
    await sleep(600);
    const { now, seen, step } = await marks(p);
    return { now, seen, step: step && /List the shelves/.test(step), says: await says(p), typed: await p.eval(`${TILE}.querySelector('.find-field input')?.value`), open: await p.eval(`document.querySelectorAll('.pane.focused .tool.open').length`) };
  };
  const right = (at, words, says) => at.now === words && at.seen && at.step && at.typed === words && at.says === says && at.open === 1;
  const search = async (words) => {
    await p.key("k", "KeyK", CTRL, 75);
    await p.waitFor(`document.querySelector('.palette input')`);
    await p.type(words);
    await p.waitFor(`document.querySelector('.palette [aria-selected=true] .hit-snippet')`);
    const hit = await p.eval(`document.querySelector('.palette [aria-selected=true]').textContent`);
    await p.key("Enter", "Enter", 0, 13);
    return hit;
  };
  const named = await search("crank-wheel");
  let at = await led(p);
  check(/Output/.test(named) && right(at, "crank-wheel", "1 of 1"), "in what a step printed, it leads to the line: its step is open, the word stands out, and the bar has it", [named, at]);
  check((await where(p)) === "find", "…with the cursor in the bar, to go on from there", await where(p));
  await p.shot(path.join(SHOTS, "find-output-1440.png"));
  await p.key("Escape", "Escape", 0, 27);
  await sleep(300);
  await search("trays crank-wheel");
  at = await led(p);
  check(right(at, "crank-wheel", "1 of 1"), "words that stand apart there lead to the longest of them", at);
  await p.eval(`document.querySelector('.pane.focused .transcript').scrollTop = 0`);
  await sleep(200);
  await search("crank-wheel");
  await sleep(300);
  at = await led(p);
  check(right(at, "crank-wheel", "1 of 1"), "the same hit once more, with the bar open, leads there again", at);
  await search("winch-handle");
  at = await led(p);
  check(right(at, "winch-handle", "1 of 1+") || right(at, "winch-handle", "1 of 1"), "one far back in another chat as well", at);
  await p.key("Escape", "Escape", 0, 27);
  await sleep(300);
  // The chat before stands beside it, its bar with it.
  await ws(p, `m.openSession('ses_find_shelves')`);
  await sleep(300);
  at = await led(p);
  check(at.now === "crank-wheel" && at.typed === "crank-wheel" && at.says === "1 of 1", "…and the bar and the marks of the chat beside it are as they were", at);
  await p.click(".pane.focused .find-close");
  // (A second press at the same spot at once is taken for the end of a double one.)
  await sleep(500);
  await search("gooseneck");
  await p.waitFor(`document.querySelector('.pane.focused .flash')`);
  check(!(await bar(p)), "words the page doesn't have lead to the message, as every other hit does", await bar(p));
  await sleep(300);

  console.log("— a note");
  const lines = Array.from({ length: 120 }, (_, i) => (i % 40 === 5 ? `Buy a tent peg, number ${i}` : `Line ${i}`));
  const note = (await probe.rpc("save_note", { id: null, title: "Camping", content: `${lines.join("\n\n")}\n\n| Thing | Where |\n| --- | --- |\n| tent | loft |\n`, base_version: null, session_id: null })).result;
  await p.eval(`__mod('lib/notes.ts').then(m => m.openNote('${note.id}'))`);
  await p.waitFor(`document.querySelector('.note-tile .cm-content')`);
  await sleep(500);
  await ctrlF(p);
  await sleep(200);
  b = await bar(p);
  check(b?.inHead && !b.covered.length && (await where(p)) === "find", "in a note the same bar stands in the same place", b);
  await look(p, "tent");
  check((await says(p)) === "1 of 4" && (await p.eval(`document.querySelectorAll('.note-tile .cm-searchMatch').length`)) > 0, "it counts and marks", await says(p));
  check(!(await p.eval(`[...document.querySelectorAll('.cm-panels, .cm-bubble')].some((e) => e.offsetHeight)`)), "…without a second bar or the format bar coming up");
  const inNote = () => p.eval(`(() => { const e = document.querySelector('.note-tile .cm-searchMatch-selected')?.getBoundingClientRect(), v = document.querySelector('.note-tile .cm-scroller').getBoundingClientRect(); return !!e && e.top >= v.top && e.bottom <= v.bottom; })()`);
  await p.key("Enter", "Enter", 0, 13);
  await sleep(300);
  check((await says(p)) === "2 of 4" && (await inNote()), "Enter goes down the page to the next one", await says(p));
  await p.key("ArrowUp", "ArrowUp", 0, 38);
  await sleep(300);
  check((await says(p)) === "1 of 4" && (await inNote()), "the arrow keys go up and down", await says(p));
  await p.key("ArrowUp", "ArrowUp", 0, 38);
  await sleep(500);
  m = await marks(p);
  check((await says(p)) === "4 of 4" && m.now === "tent" && m.seen, "a hit in a table is marked where the table is drawn", [await says(p), m]);
  check(!(await p.eval(`!!document.querySelector('[aria-label="Replace with"]')`)), "replacing is one press deeper");
  await p.click('.find-bar [aria-label="Replace"]');
  await p.click('[aria-label="Replace with"]');
  await p.type("awning");
  await p.key("Enter", "Enter", 0, 13);
  await sleep(300);
  check((await says(p)).endsWith("of 3"), "one is replaced", await says(p));
  await p.clickText(".find-bar .btn", "All");
  await sleep(300);
  const text = await p.eval(`__mod('lib/store.ts').then((m) => new Promise((r) => setTimeout(() => r(m.state.notes['${note.id}']), 1500)))`);
  check((await says(p)) === "Not found", "…and then the others", [await says(p), text?.preview]);
  await p.key("Escape", "Escape", 0, 27);
  await sleep(200);
  check((await where(p)) === "text" && !(await bar(p)), "Escape goes back into the text", await where(p));
  // One word, everywhere it is: its key, and the entry in the palette.
  await p.key("Home", "Home", CTRL, 36);
  await p.key("L", "KeyL", CTRL | SHIFT, 76);
  await sleep(400);
  const all117 = await says(p);
  check(/^1 of 11\d$/.test(all117) && (await p.eval(`document.querySelector('.find-field input').value === 'Line' && document.activeElement.ariaLabel === 'Replace with'`)), "Ctrl+Shift+L: the word at the cursor is found everywhere, and what one types goes in its place", all117);
  const rowsAt = () => p.eval(`(() => { const hit = document.querySelector('.note-tile .cm-searchMatch-selected')?.getBoundingClientRect(), l = [...document.querySelectorAll('.note-tile .cm-line')].find((e) => e.textContent === 'Line 9'); return { hit: hit && Math.round(hit.top), line: Math.round(l.getBoundingClientRect().top), bar: Math.round(document.querySelector('.find-bar').getBoundingClientRect().bottom) }; })()`);
  const two = await rowsAt();
  check(two.hit >= two.bar, "…the first one stands under the bar, not behind its second row", two);
  await p.click('.find-bar [aria-label="Next"]');
  await p.click('.find-bar [aria-label="Next"]');
  await sleep(300);
  const third = await rowsAt();
  await p.click('.find-bar [aria-label="Replace"]');
  await sleep(300);
  const less = await rowsAt(), field = await p.eval(`document.activeElement.ariaLabel`);
  await p.click('.find-bar [aria-label="Replace"]');
  await sleep(300);
  const more = await rowsAt();
  check(less.bar < third.bar && more.bar === third.bar && Math.abs(more.line - less.line) <= 1 && more.hit >= more.bar, "the second row comes and goes, and what one reads stands still", [third, less, more]);
  check(field === "Find in note" && (await p.eval(`document.activeElement.ariaLabel`)) === "Replace with", "…and the cursor is in the field that is there to be typed in", field);
  await p.type("Row");
  await p.key("Enter", "Enter", CTRL, 13);
  await sleep(400);
  const rows = await p.eval(`[...document.querySelectorAll('.note-tile .cm-line')].filter((e) => /^Row \\d+$/.test(e.textContent)).length`);
  check((await says(p)) === "Not found" && rows > 5, "Ctrl+Enter: all of them at once", [await says(p), rows]);
  await p.key("Escape", "Escape", 0, 27);
  await p.key("z", "KeyZ", CTRL, 90);
  await sleep(300);
  check(await p.eval(`[...document.querySelectorAll('.note-tile .cm-line')].filter((e) => /^Line \\d+$/.test(e.textContent)).length > 5`), "…and one step back");
  await p.key("Home", "Home", CTRL, 36);
  await p.key("ArrowDown", "ArrowDown", 0, 40);
  await p.key("L", "KeyL", CTRL | SHIFT, 76);
  await sleep(300);
  check((await p.eval(`document.activeElement.ariaLabel`)) === "Find in note" && (await p.eval(`!!document.querySelector('[aria-label="Replace with"]')`)), "with no word at the cursor one types first what to look for", await p.eval(`document.activeElement.ariaLabel`));
  await p.key("Escape", "Escape", 0, 27);
  await sleep(200);
  const palette = async (words) => {
    // (In the text of a note as everywhere: with nothing selected Ctrl+K searches.)
    await p.key("k", "KeyK", CTRL, 75);
    await p.waitFor(`document.querySelector('.palette input')`);
    await p.type(words);
    await sleep(300);
    const got = await p.eval(`(() => { const e = document.querySelector('.palette [aria-selected=true]'); return e && [e.textContent, e.querySelector('kbd')?.textContent ?? e.querySelector('.pal-hint')?.textContent ?? '']; })()`);
    return got;
  };
  let entry = await palette("replace");
  check(/^Replace in this note/.test(entry?.[0] ?? ""), "the palette knows it as well", entry);
  await p.key("Enter", "Enter", 0, 13);
  await sleep(400);
  check(await p.eval(`!!document.querySelector('.note-tile [aria-label="Replace with"]')`), "…and opens it in the note one was in");
  await p.key("Escape", "Escape", 0, 27);
  await sleep(200);
  // At the very top: the second row covers the first lines, and gives them back.
  const height = (to) => p.eval(`(() => { const s = document.querySelector('.note-tile .cm-scroller'); if (${to ?? null} !== null) s.scrollTop = ${to ?? null}; return Math.round(s.scrollTop); })()`);
  await p.key("Home", "Home", CTRL, 36);
  await ctrlF(p);
  await sleep(200);
  await look(p, "tent");
  await height(0);
  await sleep(200);
  await p.click('.find-bar [aria-label="Replace"]');
  await sleep(300);
  const covered = await height();
  await p.key("Escape", "Escape", 0, 27);
  await sleep(300);
  check(covered > 0 && (await height()) === 0, "closed again at the top of a note, its first line is there as before", [covered, await height()]);
  await ws(p, `m.closePane()`);

  console.log("— a file");
  await p.eval(`__mod('lib/fileOpen.ts').then(m => m.openFileTile({ name: 'build.log', text: ${JSON.stringify(Array.from({ length: 600 }, (_, i) => (i % 100 === 50 ? `error at ${i}` : `line ${i}`)).join("\n"))} }))`);
  await p.waitFor(`document.querySelector('.file-tile .cm-content')`);
  await sleep(300);
  await ctrlF(p);
  await sleep(200);
  await look(p, "error");
  b = await bar(p);
  check(b?.inHead && (await says(p)) === "1 of 6" && !(await p.eval(`!!document.querySelector('.find-bar [aria-label="Replace"]')`)), "a file that is read has it too, with nothing to replace", [b, await says(p)]);
  for (let i = 0; i < 3; i++) await p.click('.find-bar [aria-label="Next"]'), await sleep(120);
  check((await says(p)) === "4 of 6" && (await p.eval(`(() => { const e = document.querySelector('.file-tile .cm-searchMatch-selected')?.getBoundingClientRect(), v = document.querySelector('.file-tile .cm-scroller').getBoundingClientRect(); return !!e && e.top >= v.top && e.bottom <= v.bottom; })()`)), "its arrows go along, the hit in view", await says(p));
  await p.key("Escape", "Escape", 0, 27);
  // A line by its number.
  const top = () => p.eval(`document.querySelector('.file-tile .cm-scroller').scrollTop`);
  const went = () => p.eval(`(() => { const e = document.querySelector('.file-tile .cm-went'), r = e?.getBoundingClientRect(), v = document.querySelector('.file-tile .cm-scroller').getBoundingClientRect(); return e && [e.textContent, r.top >= v.top && r.bottom <= v.bottom]; })()`);
  await p.key("g", "KeyG", CTRL | 1, 71);
  await sleep(250);
  b = await bar(p);
  check(b?.inHead && (await p.eval(`document.activeElement.ariaLabel`)) === "Go to line" && (await says(p)) === "1 to 600", "Ctrl+Alt+G: the same bar, for the number of a line", [b, await says(p)]);
  await p.type("420");
  await sleep(300);
  check((await went())?.join() === "line 419,true", "the text goes along while one types, the line stands out", await went());
  await p.key("Enter", "Enter", 0, 13);
  await sleep(250);
  check(!(await bar(p)) && (await where(p)) === "text" && (await went())?.join() === "line 419,true", "Enter stays there", [await where(p), await went()]);
  const stood = await top();
  await p.click('.file-tile [aria-label="File options"], .file-tile .head-controls [aria-haspopup="menu"]');
  await sleep(250);
  await p.clickText(".menu-item", "Go to line");
  await sleep(250);
  await p.type("7");
  await sleep(300);
  check((await went())?.[0] === "line 6" && (await top()) < stood - 500, "the file's menu has it too", [await went(), await top()]);
  await p.key("Escape", "Escape", 0, 27);
  await sleep(250);
  check(Math.abs((await top()) - stood) < 2 && !(await bar(p)), "Escape: back to where one was", [await top(), stood]);
  await p.eval(`(() => { document.querySelector('.file-tile .cm-scroller').scrollTop = 0; })()`);
  await sleep(200);
  await p.key("g", "KeyG", CTRL | 1, 71);
  await sleep(250);
  await p.type("420");
  await sleep(300);
  const far = await top();
  await p.key("Escape", "Escape", 0, 27);
  await sleep(300);
  check(far > 1000 && (await top()) === 0, "…from the very top as well", [far, await top()]);
  entry = await palette("go to line");
  check(/^Go to line/.test(entry?.[0] ?? ""), "and the palette", entry);
  await p.key("Escape", "Escape", 0, 27);
  await sleep(200);
  await ws(p, `m.closePane()`);
  await p.eval(`__mod('lib/fileOpen.ts').then(m => m.openFileTile({ name: 'README.md', text: ${JSON.stringify(`# Pump\n\nThe **pump** hums.\n\n${"Nothing here.\n\n".repeat(80)}The pump rests.`)} }))`);
  await p.waitFor(`document.querySelector('.file-md .md')`);
  await sleep(300);
  await ctrlF(p);
  await sleep(200);
  await look(p, "the pump");
  m = await marks(p);
  check((await says(p)) === "1 of 2" && m.now === "The pump" && m.seen && (await p.eval(`!!document.querySelector('.file-md')`)), "a page that is drawn stays drawn, and a hit goes over what is bold", [await says(p), m]);
  await p.key("Enter", "Enter", 0, 13);
  await sleep(200);
  check((await says(p)) === "2 of 2" && (await marks(p)).seen, "…and further down", await says(p));
  await p.key("Escape", "Escape", 0, 27);

  console.log("— a terminal");
  await probe.rpc("set_terminal_settings", { settings: { access: "sandboxed", idle_minutes: 60 } });
  await ws(p, `m.openPane({ type: 'terminal', machine: null }, m.workspace.focused(), 'right')`);
  await p.waitFor(`document.querySelector('.xterm-rows')?.textContent.includes('Welcome')`);
  await sleep(400);
  for (const word of ["one", "two", "three"]) {
    await p.type(`echo pump ${word}`);
    await p.key("Enter", "Enter", 0, 13);
    await p.waitFor(`document.querySelector('.xterm-rows').textContent.split('pump ${word}').length === 3`);
  }
  await p.key("F", "KeyF", CTRL | SHIFT, 70);
  await p.waitFor(`document.querySelector('.term-tile .find-bar')`);
  await look(p, "pump");
  b = await bar(p);
  check(b?.inHead && !b.covered.length && (await says(p)) === "1 of 6", "Ctrl+Shift+F puts the same bar into a terminal, and it says how many", [b, await says(p)]);
  await p.key("Enter", "Enter", 0, 13);
  await sleep(200);
  check((await says(p)) === "2 of 6", "Enter goes on to what it said before", await says(p));
  await p.key("Escape", "Escape", 0, 27);
  await sleep(200);
  check(!(await bar(p)) && (await p.eval(`document.activeElement.classList.contains('xterm-helper-textarea')`)), "Escape leaves, and the terminal has the keyboard again");
  await ws(p, `m.closePane()`);

  console.log("— a web page");
  const site = (await probe.rpc("create_board", { session_id: "ses_7d3a91e5c4b2", title: "Pumps", content: { type: "url", url: "https://example.test/report" }, placed: true })).result;
  await ws(p, `m.openBoard('${site.id}', { pane: m.workspace.focused() })`);
  await p.waitFor(`document.querySelector('.wv-canvas.shown')`);
  await p.click(".wv-canvas");
  await ctrlF(p);
  await p.waitFor(`document.querySelector('.web-view .find-bar')`);
  await look(p, "Report");
  b = await bar(p);
  check(b?.inHead && !b.covered.length && (await says(p)) === "Found", "and into a web page", [b, await says(p)]);
  await p.key("Escape", "Escape", 0, 27);
  await sleep(200);
  check(!(await bar(p)) && (await p.eval(`document.activeElement.classList.contains('wv-keys')`)), "Escape leaves, and the page has the keyboard again");

  for (const [name, w, h] of [["a phone", 412, 915], ["a cover screen", 344, 882]]) {
    console.log(`— ${name}`);
    await mock("/__mock/mosaics/reset");
    const t = await device();
    await t.viewport(w, h, true, 2, { screen: false });
    await signIn(t, "Phone");
    await ws(t, `m.openSession('ses_7d3a91e5c4b2', { pane: m.workspace.focused() })`);
    await t.waitFor(`document.querySelector('.transcript [data-seq]')`);
    await sleep(700);
    await t.eval(`Promise.all([__mod('lib/bus.ts'), __mod('lib/workspace.ts')]).then(([b, m]) => b.paneAction(m.workspace.focused(), 'find'))`);
    await t.waitFor(`document.querySelector('.find-bar')`);
    await sleep(300);
    const at = await bar(t);
    check(at.inHead && !at.covered.length && !at.small && !at.out, "the bar stands in the header, whole, and each of its buttons can be pressed", at);
    await look(t, "healthz");
    check(/^1 of \d+$/.test(await says(t)) && (await marks(t)).seen, "it finds", [await says(t), await marks(t)]);
    await t.eval(`history.back()`);
    await sleep(400);
    check(!(await bar(t)) && (await t.eval(`!!document.querySelector('.transcript [data-seq]')`)), "Back closes the bar and stays in the chat");
    // A hit of the search over all chats, marked "Output".
    await t.eval(`__mod('lib/ui.ts').then((m) => m.setDrawerOpen(true))`);
    await t.waitFor(`document.querySelector('.drawer-layer.open .sb-search input')`);
    await sleep(350);
    await t.eval(`(() => { const i = document.querySelector('.drawer-layer.open .sb-search input'); i.focus(); i.value = 'crank-wheel'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await t.waitFor(`document.querySelector('.drawer-layer.open .hit')`);
    await sleep(300);
    const hit = await t.box(".drawer-layer.open .hit");
    await t.tap(hit.cx, hit.cy);
    const to = await led(t);
    check(right(to, "crank-wheel", "1 of 1") && (await bar(t)).inHead, "a hit in what a step printed leads to the line", to);
    check(!(await t.eval(`document.activeElement?.matches('input, textarea')`)), "…without the keyboard coming up over it", await t.eval(`document.activeElement?.outerHTML.slice(0, 80)`));
    await t.shot(path.join(SHOTS, `find-output-${w}.png`));
    await t.eval(`history.back()`);
    await sleep(400);
    check(!(await bar(t)) && (await t.eval(`document.querySelector('.pane.focused .transcript').textContent.includes('What is on the shelves?')`)), "Back closes the bar and stays there");
    await t.close();
  }

  probe.close();
  await finish([p]);
});
