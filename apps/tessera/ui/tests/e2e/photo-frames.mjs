// A chat with photos opened while the part that draws them (FileCard.tsx) is still on its way: each photo has its frame from the first
// picture on. No box of a picture that isn't there, and nothing moves when the part comes. Counted, no clock: the part is held back until
// the page was measured.
import { check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";

const PANE = ".pane.focused .transcript";
/** A photo as heavy as one (its grain doesn't compress): the server tells of it instead of sending it with the words. */
const photo = (w, h) => `(() => { const c = document.createElement('canvas'); c.width = ${w}; c.height = ${h}; const g = c.getContext('2d'), d = g.createImageData(${w}, ${h}); let n = ${w * h}; for (let i = 0; i < d.data.length; i += 4) { n = (n * 1103515245 + 12345) & 0x7fffffff; d.data[i] = 90 + (n >> 16) % 80; d.data[i + 1] = 110 + (n >> 18) % 60; d.data[i + 2] = 70 + (n >> 20) % 50; d.data[i + 3] = 255; } g.putImageData(d, 0, 0); return c.toDataURL('image/jpeg', .8).split(',')[1]; })()`;
const look = (p) => p.eval(`(() => { const t = document.querySelector('${PANE}'), all = [...t.querySelectorAll('.bubble-img')];
  return { high: t.scrollHeight, rows: t.querySelectorAll('.msg-user').length, frames: all.map((e) => { const r = e.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)].join('x'); }), empty: all.filter((e) => { const i = e.querySelector('img'); return i && !i.getAttribute('src'); }).length, part: t.querySelectorAll('.bubble-img [data-name]').length }; })()`);

run(async () => {
  for (const [size, w, h, touch, dpr] of [["phone", 412, 915, true, 2.625], ["desktop", 1440, 900, false, 1]]) {
    await mock("/__mock/reset");
    const p = await device();
    await p.viewport(w, h, touch, dpr);
    await signIn(p, "Photo frames");
    const sent = async (i, ...sides) => Promise.all(sides.map(async ([a, b], n) => ({ name: `bed-${i}-${n}.jpg`, mime: "image/jpeg", picture: true, data: await p.eval(photo(a, b)) })));
    const s = await mock("/__mock/draw-chat", { title: "Garden", turns: [
      { q: "What grows here?", answer: "Basil.", sent: await sent(1, [300, 400]) }, { q: "And here?", answer: "Thyme.", sent: await sent(2, [640, 300]) },
      { q: "Which of these two?", answer: "The left one.", sent: await sent(3, [400, 300], [300, 400]) }, { q: "And this one?", answer: "Mint.", sent: await sent(4, [500, 500]) }] });
    await p.eval(`__mod('lib/workspace.ts').then((m) => { m.openSession('${s.session.id}', { pane: m.workspace.focused() }); })`);
    await p.waitFor(`document.querySelectorAll('${PANE} .bubble-img [data-name]').length === 5`, 10000);
    await sleep(800);
    // The app opened anew, and the part doesn't come yet.
    const held = [];
    let hold = true;
    p.on("Fetch.requestPaused", ({ requestId }) => (hold ? held.push(requestId) : void p.send("Fetch.continueRequest", { requestId }).catch(() => {})));
    await p.send("Fetch.enable", { patterns: [{ urlPattern: "*FileCard*" }] });
    await mock("/__mock/file-pace", { ms: 60000 });
    await p.reload(200);
    await p.waitFor(`document.querySelectorAll('${PANE} .bubble-img').length === 5`, 20000);
    await sleep(600);
    const before = await look(p);
    check(held.length > 0 && !before.part, `${size}: the words are there, the part that draws photos isn't`, { held: held.length, ...before });
    check(before.empty === 0, `${size}: no photo stands there as a picture that is missing (${before.empty} of ${before.frames.length})`, before.frames);
    hold = false;
    for (const requestId of held) await p.send("Fetch.continueRequest", { requestId });
    await p.waitFor(`document.querySelectorAll('${PANE} .bubble-img [data-name]').length === 5`, 10000);
    await sleep(400);
    const after = await look(p);
    check(before.frames.join() === after.frames.join(), `${size}: each photo has its frame from the first`, { before: before.frames, after: after.frames });
    check(Math.abs(before.high - after.high) <= 1, `${size}: nothing moves when the part comes (${after.high - before.high} px)`, { before: before.high, after: after.high });
    check(!p.errors.length, `${size}: no page errors`, p.errors.slice(0, 2));
    await mock("/__mock/file-pace", {});
    await p.close();
  }
  finish();
});
