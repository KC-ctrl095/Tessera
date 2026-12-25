// Long things in the message box and in what I sent. The box never leaves its tile with its send button: in a new chat
// the greeting gives way, beside another tile it stops growing sooner. The look into a pasted text closes with Escape.
// Code between ``` is drawn as code in my message too, and the box doesn't look for spelling mistakes in it.
import { SHOTS, check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";

const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => { ${js} })`);
const paste = (p, lines) => p.eval(`(() => {
  const ta = document.activeElement, dt = new DataTransfer();
  dt.setData('text/plain', Array.from({ length: ${lines} }, (_, i) => 'Line ' + i + ' of the pump log').join('\\n'));
  ta.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
})()`);
/** The box in its tile: whether Send is in view, what of the greeting is, and how much of a chat is left above it. */
const seen = (p) => p.eval(`(() => {
  const tile = document.querySelector('.pane.focused'), t = tile.getBoundingClientRect(), r = (s) => tile.querySelector(s)?.getBoundingClientRect();
  const send = r('.send-btn'), box = r('.composer'), at = document.elementFromPoint(send.x + send.width / 2, send.y + send.height / 2);
  const shown = (s) => !![...tile.querySelectorAll(s)].some((e) => e.checkVisibility() && e.getBoundingClientRect().bottom > t.top && e.getBoundingClientRect().height > 0);
  return { send: send.bottom <= Math.min(t.bottom, innerHeight) + 0.5 && !!at?.closest('.send-btn'), top: Math.round(box.top - t.top), title: shown('.hero-title'), tips: shown('.hero-tips'), peek: Math.round(r('.pasted-peek-text')?.height ?? 0), text: Math.round(r('.composer textarea').height), chat: Math.round(r('.transcript')?.height ?? 0) };
})()`);

run(async () => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const p = await device();
  for (const [name, w, h, mobile] of [["desktop", 1440, 900, false], ["half", 720, 900, false], ["tablet", 1316, 822, true], ["cover, keys up", 344, 540, true]]) {
    console.log(`— a new chat, ${name}`);
    await p.viewport(w, h, mobile, mobile ? 2 : 1, { screen: false });
    if (name === "desktop") await signIn(p, "Desktop");
    await sleep(300);
    const id = await ws(p, `return m.newChat({ pane: m.workspace.focused() })`);
    await p.waitFor(`document.querySelector('.pane.focused .hero .composer textarea')`);
    await p.eval(`document.querySelector('.pane.focused .composer textarea').focus()`);
    await sleep(400);
    const empty = await seen(p);
    check(empty.send && empty.title, "empty: the greeting and the box", empty);
    await p.type("one\ntwo\nthree\nfour\nfive\nsix\nseven");
    await sleep(200);
    const seven = await seen(p);
    check(seven.send && (h < 800 || seven.title), "seven lines: Send is in view, and the greeting where there is room", seven);
    await paste(p, 400);
    await p.waitFor(`document.querySelector('.pasted-open')`);
    await p.click(".pane.focused .pasted-open");
    await sleep(400);
    const open = await seen(p);
    check(open.send && open.peek >= 48 && open.top >= 0, "a look into 400 pasted lines: the box is in the tile, with its button", open);
    await p.shot(`${SHOTS}/long-text-${name.split(",")[0]}.png`);
    await p.key("Escape", "Escape", 0, 27);
    await sleep(300);
    const shut = await seen(p);
    check(!shut.peek && shut.title === seven.title && (await p.eval(`document.querySelector('.pane.focused .composer textarea').value.split('\\n').length`)) === 7, "Escape closes that look, nothing else, and the greeting is there again", shut);
    await ws(p, `m.setComposerAttachments(m.draftIdentity('${id}'), []); m.setDraft('${id}', '')`);
  }

  console.log("— a chat in half the window's height");
  await p.viewport(1440, 900);
  const chat = await ws(p, `return m.openSession('ses_7d3a91e5c4b2', { pane: m.workspace.focused() })`);
  await ws(p, `m.openSession('ses_5a3e8f10c2d9', { pane: '${chat}', zone: 'bottom' }); m.focusPane('${chat}')`);
  await sleep(700);
  await p.eval(`document.querySelector('.pane.focused .composer textarea').focus()`);
  await p.type(Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n"));
  await sleep(300);
  const half = await seen(p);
  check(half.send && half.chat > 100, "forty lines: the chat is still there above them", half);
  await paste(p, 400);
  await p.waitFor(`document.querySelector('.pane.focused .pasted-open')`);
  await p.click(".pane.focused .pasted-open");
  await sleep(400);
  const both = await seen(p);
  check(both.send && both.peek >= 48, "…and a pasted text looked into: Send stays in the tile", both);
  await ws(p, `m.setComposerAttachments(m.draftIdentity('${chat}'), []); m.setDraft('${chat}', '')`);
  await sleep(200);

  console.log("— the words in an empty box, with the cursor in it");
  for (const w of [344, 300, 260, 236]) {
    await p.viewport(w, 900);
    await sleep(350);
    const words = await p.eval(`(() => { const t = document.querySelector('.pane.focused .composer textarea'), css = getComputedStyle(t), pen = document.createElement('canvas').getContext('2d'); t.focus(); pen.font = css.fontSize + ' ' + css.fontFamily; return { says: t.placeholder, room: t.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight), needs: Math.ceil(pen.measureText(t.placeholder).width) }; })()`);
    check(words.needs <= words.room + 1, `${w} wide: they fit, none is cut in the middle`, words);
  }
  await p.viewport(1440, 900);
  await sleep(300);

  console.log("— code of mine");
  const spell = () => p.eval(`document.querySelector('.pane.focused .composer textarea').spellcheck`);
  await p.type("The pump stps after");
  check(await spell(), "words are looked at for mistakes");
  await p.type("\n\n```js\nconst litres = 12 * barrel;\nopen(litres);\n```\nWhy?");
  await sleep(100);
  check(!(await spell()), "with code among them they aren't");
  await p.key("Enter", "Enter", 0, 13);
  await p.waitFor(`document.querySelector('.pane.focused .msg-user .code-block')`);
  await sleep(500);
  // What I wrote is one text with the code standing in it: the words before and after, and the line boxes they end and begin with.
  const mine = await p.eval(`(() => {
    const b = [...document.querySelectorAll('.pane.focused .msg-user .bubble')].at(-1), text = b.querySelector('.bubble-text'), code = b.querySelector('.code-block'), block = [...text.children].find((e) => e.contains(code));
    const line = parseFloat(getComputedStyle(text).lineHeight), box = code.getBoundingClientRect();
    const part = (set) => { const r = document.createRange(); r.selectNodeContents(text); set(r); const lines = [...r.getClientRects()].filter((x) => x.width), ends = (x) => (line - x.height) / 2; return { says: r.toString(), top: lines[0].top - ends(lines[0]), bottom: lines.at(-1).bottom + ends(lines.at(-1)) }; };
    const before = part((r) => r.setEndBefore(block)), after = part((r) => r.setStartAfter(block));
    return { words: [before.says, after.says], gaps: [box.top - before.bottom, after.top - box.bottom].map(Math.round), lang: code.querySelector('.code-head span')?.textContent, code: code.querySelector('pre').textContent.trimEnd(), font: getComputedStyle(code.querySelector('code')).fontFamily, ticks: b.textContent.includes('\`\`\`'), wide: b.scrollWidth <= b.clientWidth };
  })()`);
  check(mine.words.join("|") === "The pump stps after|Why?" && mine.lang === "js" && mine.code === "const litres = 12 * barrel;\nopen(litres);" && !mine.ticks && mine.wide, "in my message it is drawn as code, the words around it as they were", mine);
  check(mine.gaps.every((g) => g >= 6 && g <= 12), "…with some air between them", mine.gaps);
  await p.shot(`${SHOTS}/long-text-code.png`);
  await p.type("```js\nopen(litres);\n```");
  await p.key("Enter", "Enter", 0, 13);
  await p.waitFor(`document.querySelectorAll('.pane.focused .msg-user .code-block').length === 2`);
  await sleep(500);
  const alone = await p.eval(`(() => { const b = [...document.querySelectorAll('.pane.focused .msg-user .bubble')].at(-1), css = getComputedStyle(b), box = b.getBoundingClientRect(), code = b.querySelector('.code-block').getBoundingClientRect(); return [code.top - box.top - parseFloat(css.paddingTop), box.bottom - code.bottom - parseFloat(css.paddingBottom)].map(Math.round); })()`);
  check(alone.every((g) => g >= 0 && g <= 4), "code alone in a message has no more room around it than words have", alone);
  await p.type("Only ``` in a line, and\n```\nnever closed");
  await p.key("Enter", "Enter", 0, 13);
  await p.waitFor(`[...document.querySelectorAll('.pane.focused .msg-user .bubble-text')].some((e) => e.textContent.includes('never closed'))`);
  check(await p.eval(`[...document.querySelectorAll('.pane.focused .msg-user .bubble-text')].at(-1).textContent === 'Only \`\`\` in a line, and\\n\`\`\`\\nnever closed'`), "what is no code stays as it was written");

  await finish([p]);
});
