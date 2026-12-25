// The keys of the message box besides writing. Escape in the empty box of a chat that works says "Esc again to stop",
// and the second one stops it, as Stop does; so does "Stop this chat" in the palette, there only while it works. The
// arrow up in the empty box brings back what I wrote last in this chat, then what was before it, and down goes back. With
// words of one's own in the box, or the cursor moved, the arrows are for the text.
import { SHOTS, check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";

const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => { ${js} })`);
const CHAT = "ses_7d3a91e5c4b2", CTRL = 2;
const box = (p) => p.eval(`document.querySelector('.composer textarea').value`);
const hint = (p) => p.eval(`document.querySelector('.composer textarea').placeholder`);
const busy = (p, id = CHAT) => p.eval(`__mod('lib/store.ts').then(m => m.isBusy(m.state.sessions['${id}'].info))`);
const esc = async (p) => { await p.key("Escape", "Escape", 0, 27); await sleep(120); };
const up = async (p) => { await p.key("ArrowUp", "ArrowUp", 0, 38); await sleep(80); };
const down = async (p) => { await p.key("ArrowDown", "ArrowDown", 0, 40); await sleep(80); };
const say = async (p, text) => {
  await p.click(".composer textarea");
  await p.type(text);
  await p.key("Enter", "Enter", 0, 13);
  await sleep(300);
};
const works = (p) => p.waitFor(`__mod('lib/store.ts').then(m => m.isBusy(m.state.sessions['${CHAT}'].info))`);
const rests = (p) => p.waitFor(`__mod('lib/store.ts').then(m => !m.isBusy(m.state.sessions['${CHAT}'].info))`, 15000);
const palette = async (p, words) => {
  await p.key("k", "KeyK", CTRL, 75);
  await p.waitFor(`document.activeElement?.closest('.palette')`);
  await p.type(words);
  await sleep(300);
  return p.eval(`document.querySelector('.palette-item.active')?.textContent ?? ''`);
};

run(async () => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const p = await device();
  await p.viewport(1440, 900);
  await signIn(p, "Desktop");
  await ws(p, `m.openSession('${CHAT}', { pane: m.workspace.focused() })`);
  await p.waitFor(`document.querySelector('.transcript [data-seq]')`);
  await sleep(500);

  console.log("— Escape");
  const usual = await hint(p);
  await p.click(".composer textarea");
  await sleep(300);
  await esc(p);
  check((await hint(p)) === usual, "in a chat that rests Escape does nothing", await hint(p));
  await say(p, "please stream a long answer");
  await works(p);
  await p.type("wait");
  await esc(p);
  await esc(p);
  check((await busy(p)) && (await box(p)) === "wait", "with words in the box it stops nothing, and they stay", await box(p));
  for (let i = 0; i < 4; i++) await p.key("Backspace", "Backspace", 0, 8);
  await esc(p);
  check((await busy(p)) && (await hint(p)) === "Esc again to stop", "in the empty box of a chat that works it says what the next one does", await hint(p));
  await p.shot(`${SHOTS}/box-keys-armed.png`);
  await sleep(3200);
  check((await busy(p)) && (await hint(p)) === usual, "a while later that is over", await hint(p));
  await esc(p);
  check(await busy(p), "…so one press stops nothing");
  await esc(p);
  await rests(p);
  check(!(await busy(p)) && (await hint(p)) === usual, "the second one stops the chat", await hint(p));

  console.log("— the palette");
  check(!(await palette(p, "Stop this chat")).includes("Stop this chat"), "nothing works: nothing to stop");
  await esc(p);
  await sleep(200);
  await say(p, "stream another one");
  await works(p);
  const row = await palette(p, "Stop this chat");
  check(row.includes("Stop this chat"), "while it works the palette can stop it", row);
  await p.key("Enter", "Enter", 0, 13);
  await rests(p);
  check(!(await busy(p)), "…and does");

  console.log("— the arrows");
  await p.click(".composer textarea");
  await sleep(100);
  await down(p);
  check((await box(p)) === "", "down in the empty box does nothing");
  await up(p);
  check((await box(p)) === "stream another one", "up brings back what I wrote last", await box(p));
  await up(p);
  check((await box(p)) === "please stream a long answer", "once more, what was before it", await box(p));
  await up(p);
  const third = await box(p);
  check(third && third !== "please stream a long answer", "…and what was before that", third);
  await down(p);
  await down(p);
  check((await box(p)) === "stream another one", "down goes the other way", await box(p));
  await down(p);
  check((await box(p)) === "", "…to the empty box");
  await up(p);
  await p.type("!");
  await up(p);
  check((await box(p)) === "stream another one!", "changed, it is a new message: the arrows are for its text", await box(p));
  await p.eval(`(() => { const t = document.querySelector('.composer textarea'); t.select(); })()`);
  await p.key("Backspace", "Backspace", 0, 8);
  await p.type("my own words");
  await up(p);
  await down(p);
  check((await box(p)) === "my own words", "what one is writing is never taken away", await box(p));
  await p.eval(`(() => { const t = document.querySelector('.composer textarea'); t.select(); })()`);
  await p.key("Backspace", "Backspace", 0, 8);
  await up(p);
  await p.key("ArrowLeft", "ArrowLeft", 0, 37);
  await up(p);
  check((await box(p)) === "stream another one", "with the cursor moved into it they are for the text too", await box(p));
  await p.key("Enter", "Enter", 0, 13);
  await works(p);
  check((await box(p)) === "", "sent again as it is");
  await esc(p);
  await esc(p);
  await rests(p);

  console.log("— further back than what is loaded");
  const LONG = "ses_e0b6d4a29c1f";
  await ws(p, `m.openSession('${LONG}', { pane: m.workspace.focused() })`);
  await p.waitFor(`__mod('lib/store.ts').then(m => m.state.sessions['${LONG}']?.loaded)`);
  await sleep(700);
  const loaded = () => p.eval(`__mod('lib/store.ts').then(m => m.state.sessions['${LONG}'].entries.length)`);
  const mine = () => p.eval(`__mod('lib/store.ts').then(m => m.state.sessions['${LONG}'].entries.filter((e) => e.kind === 'user' && !e.author).length)`);
  await p.click(".composer textarea");
  const first = await loaded(), n = await mine();
  let last = "";
  for (let i = 0; i < n; i++) await up(p);
  last = await box(p);
  await up(p);
  await p.waitFor(`document.querySelector('.composer textarea').value !== ${JSON.stringify(last)}`, 5000).catch(() => {});
  check(last && (await box(p)) !== last && (await loaded()) > first, "what is further back is fetched", [first, await loaded(), n, last, await box(p)]);

  await finish([p]);
});
