// What holds for the newest page of a chat holds for the earlier ones, which stand in boxes (lib/transcript.ts RowBoxes), and
// what is marked stays in its chat (lib/marking.ts).
//  1. Settings, Appearance, "Work in chats", Hidden: the lines of finished turns stay away on the pages "Show earlier" brings.
//  2. The rows of those pages are skipped one by one out of view, also when the newest page holds only a few rows.
//  3. What is marked stays in its chat, also when a slider in it was pressed last.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const pane = ".pane.focused";
const fence = (o) => "```calc\n" + JSON.stringify(o) + "\n```";
const pref = (p, key, value) => p.eval(`__mod('lib/prefs.ts').then((m) => { m.setPrefs('${key}', '${value}'); })`);

/** The rows on the page, how many are skipped by themselves, and the lines of finished turns a person can see. */
const look = (p) => p.eval(`(() => {
  const all = (s) => [...document.querySelectorAll('${pane} .transcript ' + s)];
  const rows = all('.item:not(.item-foot[aria-hidden])'), folds = all('.item-fold').filter((e) => e.querySelector('.turn-fold:not(.open, .live, .goes)') && !e.matches('.watched'));
  const seen = folds.filter((e) => getComputedStyle(e).display !== 'none');
  return { rows: rows.length, outside: rows.filter((e) => e.parentElement.matches('.transcript-inner')).length, boxes: all('.item-page').length,
    settled: rows.filter((e) => e.matches('.settled')).length, finished: folds.length, seen: seen.length, words: seen.slice(0, 2).map((e) => e.innerText.trim()) };
})()`);

async function earlier(p) {
  const before = (await look(p)).rows;
  await p.eval(`document.querySelector('${pane} .load-more button').click()`);
  for (let i = 0; i < 60; i++) {
    await sleep(100);
    if ((await look(p)).rows > before && await p.eval(`!document.querySelector('${pane} .load-more button:disabled')`)) break;
  }
  await sleep(300);
}

async function pages() {
  await mock("/__mock/reset");
  const ws = await wsClient("Earlier pages");
  const id = (await ws.rpc("mock_phone_lag", { calls: 500, helpers: 0, answered: true })).result.parents[0].id;
  const p = await device();
  await p.viewport(1440, 900, false, 1);
  await signIn(p, "Earlier pages");
  await pref(p, "work", "hidden");
  await p.eval(`__mod('lib/workspace.ts').then((w) => { w.openSession('${id}', { pane: w.workspace.focused() }); })`);
  await p.waitFor(`document.querySelector('${pane} .transcript .msg-assistant')`);
  await sleep(1200);
  const opened = await look(p);
  console.log("hidden, as opened:       ", JSON.stringify(opened));
  check(opened.finished > 0 && opened.seen === 0, "work hidden: no line of a finished turn in the chat as it opens", opened);
  for (let i = 0; i < 3; i++) await earlier(p);
  const paged = await look(p);
  console.log("hidden, three pages back:", JSON.stringify(paged));
  check(paged.finished > opened.finished && paged.seen === 0, `work hidden: none on earlier pages either (${paged.seen} of ${paged.finished})`, paged);
  await p.shot(`${SHOTS}/pages-hidden.png`);
  await pref(p, "work", "line");
  await sleep(1200);
  const line = await look(p);
  console.log("one line, the same pages:", JSON.stringify(line));
  // (The newest eight never are, and some draw nothing.)
  check(line.rows > 20 && line.settled >= 10, `the rows of earlier pages are skipped one by one (${line.settled} of ${line.rows})`, line);
  check(!p.errors.length, "no page errors", p.errors.slice(0, 2));
  await p.close();
}

async function marks() {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const ws = await wsClient("Marks");
  const calc = fence({ title: "Beds", inputs: [{ type: "range", id: "n", label: "Beds", min: 1, max: 20, value: 5 }], outputs: [{ label: "Plants", expr: "n*4" }] });
  const chat = async (who) => (await ws.rpc("mock_session", { title: `${who} chat`, entries: [{ kind: "user", text: `Tell me about ${who}.` }, { kind: "assistant", text: `${who} first words.\n\n${calc}\n\n${who} last words.` }] })).result.id;
  const left = await chat("LEFT"), right = await chat("RIGHT");
  const p = await device();
  await p.viewport(1440, 900, false, 1);
  await signIn(p, "Marks");
  await p.eval(`__mod('lib/workspace.ts').then((m) => { window.__left = m.openSession('${left}', { pane: m.workspace.focused() }); })`);
  await p.waitFor(`document.querySelector('.pane.focused .calc-body input[type=range]')`, 15000);
  await p.eval(`__mod('lib/workspace.ts').then((m) => { m.openSession('${right}', { zone: 'right' }); })`);
  await p.waitFor(`document.querySelectorAll('.pane .calc-body input[type=range]').length === 2`, 15000);
  // (The part that keeps marked text in its chat loads when the app has settled.)
  await sleep(2500);
  const all = async () => {
    await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", modifiers: 2, windowsVirtualKeyCode: 65, commands: ["selectAll"] });
    await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", modifiers: 2, windowsVirtualKeyCode: 65 });
    await sleep(300);
    return p.eval(`(() => { const s = getSelection().toString(); return { left: s.includes('LEFT last words'), right: s.includes('RIGHT last words'), letters: s.length, text: s.replace(/\\s+/g, ' ').slice(0, 400), focus: document.activeElement.type ?? document.activeElement.className }; })()`);
  };
  const at = (sel) => p.eval(`(() => { const r = document.querySelector('[data-pane-id="' + window.__left + '"] ${sel}').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
  await p.mouse(...await at(".md-answer p, .md p"));
  const words = await all();
  console.log("the words pressed, Ctrl+A: ", JSON.stringify(words));
  check(words.left && !words.right, "Ctrl+A after a press on its words marks this chat only", words);
  await p.eval(`getSelection().removeAllRanges()`);
  await p.mouse(...await at(".calc-body input[type=range]"));
  const slider = await all();
  console.log("its slider pressed, Ctrl+A:", JSON.stringify(slider));
  check(slider.left && !slider.right, "Ctrl+A after a press on its slider marks this chat only", slider);
  await p.shot(`${SHOTS}/marks-slider.png`);
  check(!p.errors.length, "no page errors", p.errors.slice(0, 2));
  await p.close();
}

run(async () => {
  await pages();
  await marks();
  finish();
});
