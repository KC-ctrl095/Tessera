// Selected text must be plain to see wherever people select it: in an answer, in a
// message they sent and in a code block, dark and light. The highlight is measured
// against the surface right under the text, as this browser paints it and as the
// desktop app's engine (WebKit) paints it: WebKit turns an opaque selection colour
// into a see-through one first (`Color::blendWithWhite`), so a dark grey that looks
// fine here became near-black on a black chat there.
//
// And it stays in the chat where it began: a sentence marked in one tile, with the mouse a little over its edge, must
// not take the whole chat next to it along into the clipboard.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const SID = "ses_2b7e91c04d5a";
const pane = ".pane.focused";
const TARGETS = [
  ["an answer", `${pane} .transcript .md-answer p, ${pane} .transcript .md p`],
  ["a sent message", `${pane} .transcript .msg-user`],
  ["a code block", `${pane} .transcript .code-block pre`],
];

// Selects the element's text and measures the highlight over what is under it.
const measure = (selector) => `(() => {
  // One on screen, so the picture shows what was measured (the transcript keeps its place).
  const all = [...document.querySelectorAll(${JSON.stringify(selector)})].filter((e) => e.offsetParent && e.textContent.trim());
  const inView = (e) => { const r = e.getBoundingClientRect(); return r.top >= 60 && r.bottom <= innerHeight - 80; };
  const el = all.findLast(inView) ?? all[0];
  if (!el) return null;
  getSelection().selectAllChildren(el);
  // The element that holds the first words: its own surface (a bubble) counts.
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, { acceptNode: (t) => t.textContent.trim() ? 1 : 3 });
  const holder = walk.nextNode()?.parentElement ?? el;
  const rgba = (s) => { const m = s.match(/[\\d.]+/g)?.map(Number) ?? []; return m.length < 3 ? null : [m[0], m[1], m[2], m[3] ?? 1]; };
  const over = (top, under) => top.slice(0, 3).map((c, i) => c * top[3] + under[i] * (1 - top[3]));
  const layers = [];
  for (let n = holder; n; n = n.parentElement) layers.unshift(rgba(getComputedStyle(n).backgroundColor));
  let ground = [255, 255, 255];
  for (const l of layers) if (l && l[3] > 0) ground = over(l, ground);
  // WebKit's Color::blendWithWhite: an opaque colour becomes the see-through one
  // that looks the same over white (alpha 60 to 80 %); a see-through one is kept.
  const webkit = (c) => {
    if (c[3] < 1) return c;
    let out = c;
    for (let a = 153; a <= 204; a += 17) {
      const f = a / 255, v = c.slice(0, 3).map((x) => Math.trunc((x - (255 - a)) / f));
      out = [...v, f];
      if (v.every((x) => x >= 0)) break;
    }
    return out;
  };
  const pick = getComputedStyle(holder, "::selection");
  const sel = rgba(pick.backgroundColor) ?? [0, 0, 0, 0];
  const lum = (c) => { const v = c.map((x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const ink = rgba(pick.color) ?? rgba(getComputedStyle(holder).color);
  const seen = (s) => {
    const shown = over(s, ground);
    return {
      shown: shown.map(Math.round),
      // How far the highlight stands from the surface (0 = invisible, 441 = black on white).
      distance: Math.round(Math.hypot(...shown.map((c, i) => c - ground[i]))),
      readable: +ratio(over(ink, shown), shown).toFixed(2),
    };
  };
  return { selection: pick.backgroundColor, ground: ground.map(Math.round), browser: seen(sel), desktop: seen(webkit(sel)), chosen: getSelection().toString().trim() === el.textContent.trim() };
})()`;

async function staysInItsChat() {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const ws = await wsClient("two chats");
  const said = (who) => Array.from({ length: 30 }, (_, i) => `${who} paragraph ${i + 1}: the beds were watered and the seeds are in, line ${i + 1}.`).join("\n\n");
  const chat = async (who) => (await ws.rpc("mock_session", { title: `${who} chat`, entries: [{ kind: "user", text: `Tell me about ${who}.` }, { kind: "assistant", text: said(who) }] })).result.id;
  const left = await chat("LEFT"), right = await chat("RIGHT");
  const p = await device();
  await p.viewport(1440, 900, false, 1);
  await signIn(p, "Two chats");
  await p.eval(`__mod('lib/workspace.ts').then(m => { window.__left = m.openSession('${left}', { pane: m.workspace.focused() }); })`);
  await p.waitFor(`document.querySelector('.pane.focused .md-answer p')`);
  await p.eval(`__mod('lib/workspace.ts').then(m => { window.__right = m.openSession('${right}', { zone: 'right' }); })`);
  await p.waitFor(`document.querySelectorAll('.pane .md-answer').length === 2`);
  // The part that keeps it loads when the app has settled.
  await sleep(1500);
  const box = (which) => p.eval(`(() => {
    const tile = document.querySelector('[data-pane-id="' + window.${which} + '"]'), view = tile.querySelector('.transcript').getBoundingClientRect(), dock = tile.querySelector('.composer-dock').getBoundingClientRect();
    const row = [...tile.querySelectorAll('.md-answer p')].find(e => e.getBoundingClientRect().top > view.top + 150).getBoundingClientRect(), t = tile.getBoundingClientRect();
    return { x: t.left, right: t.right, y: row.top + row.height / 2, row: row.left, end: row.right, dock: dock.top + dock.height / 2 };
  })()`);
  const L = await box("__left"), R = await box("__right");
  const marked = () => p.eval(`(() => { const s = getSelection().toString(), n = (w) => (s.match(new RegExp(w, 'g')) ?? []).length; return { left: n('LEFT'), right: n('RIGHT'), length: s.length, end: s.slice(-50) }; })()`);
  // What is on the screen after each frame, not what is right in the end.
  const watch = (own) => p.eval(`(() => {
    window.__seen = { frames: 0, other: 0 };
    const c = new MessageChannel(), look = () => requestAnimationFrame(() => c.port2.postMessage(0));
    c.port1.onmessage = () => { if (!window.__seen) return; __seen.frames++; if (getSelection().toString().includes('${own === "LEFT" ? "RIGHT" : "LEFT"}')) __seen.other++; look(); };
    look();
  })()`);
  const seen = () => p.eval(`(() => { const s = window.__seen; window.__seen = null; return s; })()`);
  for (const [who, from, over, to] of [["LEFT", L, R.x + 12, R.x + 200], ["RIGHT", R, L.right - 12, L.right - 200]]) {
    await p.mouse(from.row + 60, from.y);
    await watch(who);
    await p.down(from.row + 60, from.y);
    await p.move(from.row + 200, from.y);
    await p.move(over, from.y);
    await sleep(150);
    const slip = await marked();
    // Further over and down: what is marked goes along at the mouse's height, in its own chat.
    await p.move(to, from.y + 40);
    await p.move(to, from.y + 90);
    await sleep(150);
    const down = await marked();
    if (who === "LEFT") await p.shot(`${SHOTS}/marked-over-the-edge.png`);
    await p.up(to, from.y + 90);
    await sleep(150);
    const s = await seen(), kept = await marked(), other = who === "LEFT" ? "right" : "left", own = who.toLowerCase();
    check(slip.length > 0 && slip.length < 90 && !slip[other], `marked in the ${own} chat, the mouse a little over its edge: only the line it is at`, slip);
    check(down[own] >= 1 && down.length < 400 && !down[other], "…and further over and down it goes on in its own chat", down);
    check(kept.length === down.length && !kept[other] && s.frames > 5 && s.other === 0, "…in every frame and after letting go", { kept, s });
  }
  // Down over the message box: its words are no part of the conversation.
  await p.down(L.row + 60, L.y);
  await p.move(L.row + 100, L.y + 30);
  await p.move(L.row + 120, L.dock);
  await sleep(150);
  const below = await marked();
  await p.up(L.row + 120, L.dock);
  check(below.left > 2 && !below.right && /line \d+\.\s*$|LEFT|watered|seeds/.test(below.end) && !/Message/.test(below.end), "down over the message box: the conversation to its end in view, no words of the box", below);
  // And back inside, the browser goes on as ever. (A press on marked words would drag them.)
  await p.mouse(L.row + 60, L.y);
  await p.down(L.row + 60, L.y);
  await p.move(R.x + 60, L.y);
  await sleep(100);
  await p.move(L.row + 120, L.y);
  await sleep(150);
  const back = await marked();
  await p.up(L.row + 120, L.y);
  check(back.length > 0 && back.length < 30 && !back.right, "back over its own words it is as long as the mouse went", back);
  // The keyboard.
  await p.mouse(L.row + 60, L.y);
  await p.key("a", "KeyA", 2, 65);
  await sleep(200);
  const all = await marked();
  check(all.left === 31 && !all.right && all.end.trim().endsWith("line 30."), "Ctrl+A marks this conversation, without the chat next to it and the list of chats", all);
  await p.shot(`${SHOTS}/marked-all.png`);
  // A click into the text, to read or scroll: no lines around the reading area. Moving in it by keys shows where they work.
  const ring = () => p.eval(`(() => { const e = document.activeElement; return [e.matches('.transcript'), getComputedStyle(e).outlineStyle].join(); })()`);
  await p.key("Escape", "Escape", 0, 27);
  await p.mouse(L.row + 60, L.y);
  await p.down(L.row + 60, L.y);
  await p.up(L.row + 60, L.y);
  const clicked = await ring();
  await p.key("PageUp", "PageUp", 0, 33);
  const keys = await ring();
  check(clicked === "true,none" && keys === "true,solid", "a click into the text draws no lines around it, the keys that scroll it do", { clicked, keys });
  console.log("errors", p.errors);
  check(!p.errors.length, "two chats: no page errors", p.errors);
  await p.close();
}

run(async () => {
  await staysInItsChat();
  if (process.env.ONLY === "marking") return finish();
  for (const theme of ["dark", "light"]) {
    await mock("/__mock/reset");
    const p = await device();
    await p.viewport(1440, 900, false, 1);
    await signIn(p, `Selection ${theme}`);
    await p.theme(theme);
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${SID}', { pane: m.workspace.focused() }))`);
    await p.waitFor(`document.querySelector('${pane} .transcript .msg-user')`, 10000);
    await sleep(800);
    for (const [name, selector] of TARGETS) {
      const m = await p.eval(measure(selector));
      check(!!m, `${theme}: found text to select in ${name}`);
      if (!m) continue;
      console.log(theme, name, JSON.stringify(m));
      check(m.chosen, `${theme}: the text of ${name} can be selected`, m);
      for (const where of ["browser", "desktop"]) {
        const app = where === "browser" ? "in a browser" : "in the desktop app";
        check(m[where].distance >= 70, `${theme}: selected text in ${name} stands out from the surface under it ${app}`, m);
        check(m[where].readable >= 4.5, `${theme}: selected text in ${name} stays easy to read ${app}`, m);
      }
      await sleep(150);
      await p.shot(`${SHOTS}/selection-${name.replace(/^an? /, "").replace(/ /g, "-")}-${theme}.png`);
    }
    await p.eval(`getSelection().removeAllRanges()`);
    // An answer that gets its final form is off the page for a moment, and another one may ask then what is marked.
    const again = await p.eval(`(async () => {
      const { saveSelection, restoreSelection } = await __mod('lib/mdstream.ts'), { selected } = await __mod('lib/markdown.ts');
      const words = document.querySelector('${pane} .msg-assistant p'), rest = () => new Promise((r) => setTimeout(r, 60));
      getSelection().selectAllChildren(words); await rest();
      const was = saveSelection([words]); getSelection().removeAllRanges(); await rest();
      const none = selected() === null; restoreSelection(was, [words]);
      return { was: !!was, none, known: !!selected() };
    })()`);
    check(again.was && again.none && again.known, `${theme}: words the app marks again are known to be marked at once`, again);
    await p.eval(`getSelection().removeAllRanges()`);
    console.log("errors", p.errors);
    check(!p.errors.length, `${theme}: no page errors`, p.errors);
    await p.close();
  }
  finish();
});
