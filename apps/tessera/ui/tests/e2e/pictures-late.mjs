// What a person has while a picture of a message is on its way, and when it can't come (its words are there before it, see
// pictures-apart): it is never cut, it keeps its name, it is there when somebody who goes up gets to it, and it is asked for
// again. With INSIDE=1 the pictures are in the messages, as a server from before sends them: what can be asked there holds too.
// Synthetic content only.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, unfold } from "./cdp.mjs";

const PANE = ".pane.focused .transcript", INSIDE = !!process.env.INSIDE;
/** A photo as heavy as one: its grain doesn't compress. */
const photo = (w, h, label) => `(() => { const c = document.createElement('canvas'); c.width = ${w}; c.height = ${h}; const g = c.getContext('2d'), d = g.createImageData(${w}, ${h}); let n = ${w * h + label.length}; for (let i = 0; i < d.data.length; i += 4) { n = (n * 1103515245 + 12345) & 0x7fffffff; d.data[i] = 90 + (n >> 16) % 80; d.data[i + 1] = 110 + (n >> 18) % 60; d.data[i + 2] = 70 + (n >> 20) % 50; d.data[i + 3] = 255; } g.putImageData(d, 0, 0); g.fillStyle = '#fff'; g.font = 'bold ' + ${h} / 6 + 'px sans-serif'; g.fillText('${label}', ${w} * .06, ${h} * .3); return c.toDataURL('image/jpeg', .8).split(',')[1]; })()`;
/** The same with the note a camera writes when it was held upright: stored lying down, to be turned by a quarter. */
const turned = (w, h, label) => `(() => { const b = atob(${photo(w, h, label)}), s = (...n) => String.fromCharCode(...n);
  return btoa(b.slice(0, 2) + s(0xff, 0xe1, 0, 0x22) + 'Exif' + s(0, 0) + 'MM' + s(0, 0x2a, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0) + b.slice(2)); })()`;
const last = async () => (await mock("/__mock/requests")).at(-1)?.id ?? 0;
const asked = async (from) => (await mock("/__mock/requests")).filter((r) => r.id > from && r.method === "read_shared_file").length;
const words = (n) => "The soil is dry at the left edge, and the basil wants water in the evening. ".repeat(n);

run(async () => {
  await mock("/__mock/reset");
  if (INSIDE) await mock("/__mock/pictures", { inside: true });
  const p = await device();
  await p.viewport(412, 915, true, 2.625);
  await signIn(p, "Pictures late");
  const open = (id) => p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', { pane: m.workspace.focused() }))`);
  const draw = (title, turns) => mock("/__mock/draw-chat", { title, turns }).then((s) => s.session.id);
  const sent = async (n) => [{ name: `bed-${n}.jpg`, mime: "image/jpeg", picture: true, data: await p.eval(photo(300 + 10 * n, 400, `BED ${n}`)) }];
  const saves = () => p.eval(`(() => { window.__saved = []; const a = HTMLAnchorElement.prototype; window.__click ??= a.click; a.click = function () { if (this.download) window.__saved.push(this.download); else window.__click.call(this); }; })()`);
  const up = (by) => p.eval(`(() => { const t = document.querySelector('${PANE}'); t.dispatchEvent(new WheelEvent('wheel', { deltaY: -300, bubbles: true })); t.scrollTop -= ${by}; return t.scrollTop > 0; })()`);
  const shown = `!!document.querySelector('${PANE} .bubble-img img')?.naturalWidth`;

  console.log("— a photo a camera stored lying down, in a tool's opened step");
  const image = { mime: "image/jpeg", data: await p.eval(turned(800, 600, "UPRIGHT")) };
  await mock("/__mock/file-pace", { ms: 1200 });
  await open(await draw("Turned", [{ q: "Look at the photo.", answer: "A bed with basil.", steps: [{ tool: "read", args: { path: "IMG_2041.jpg" }, text: "Image IMG_2041.jpg:", picture: image }] }]));
  await p.waitFor(`document.querySelector('${PANE} .msg-user')`, 15000);
  await unfold(p);
  await p.waitFor(`document.querySelector('${PANE} .tool-head')`, 8000);
  await p.eval(`(() => { const h = [...document.querySelectorAll('${PANE} .tool-head')].at(-1); h.scrollIntoView({ block: 'center' }); h.click(); })()`);
  const box = (sel) => p.eval(`(() => { const i = document.querySelector('${PANE} .tool-images ${sel}'), r = i.getBoundingClientRect(); return { box: [r.width, r.height].map(Math.round), own: [i.naturalWidth, i.naturalHeight], signs: i.querySelectorAll('.tess').length }; })()`);
  // (On a busy computer the part that draws them can take a while: until then something else stands there.)
  await p.waitFor(`document.querySelector('${PANE} .tool-images ${INSIDE ? "img" : "span.coming"}')`, 8000);
  await sleep(600);
  const frame = INSIDE ? undefined : await box(".coming");
  if (!INSIDE) await p.shot(`${SHOTS}/pictures-late-coming.png`);
  await p.waitFor(`document.querySelector('${PANE} .tool-images img')?.naturalWidth`, 8000);
  await sleep(200);
  const look = await box("img");
  check(look.own[0] < look.own[1] && Math.abs(look.box[0] / look.box[1] / (look.own[0] / look.own[1]) - 1) < 0.03, "all of it is seen, as wide and as tall as it is", look);
  if (!INSIDE) check(frame.signs === 1 && frame.box.join() === look.box.join(), "…and its frame had that shape before it came, with a sign that it is on its way", { frame, look });
  await p.shot(`${SHOTS}/pictures-late-turned.png`);
  await mock("/__mock/file-pace", {});

  if (!INSIDE) {
    console.log("— how far ahead a photo of mine is there, for somebody who goes up");
    const turns = [];
    for (let n = 0; n < 14; n++) turns.push({ q: `Bed ${n}: what grows here?`, answer: words(3), sent: await sent(n) });
    await open(await draw("Ahead", turns));
    await p.waitFor(`document.querySelectorAll('${PANE} .msg-user').length === 14 && document.querySelector('${PANE} .bubble-img img')`, 15000);
    await sleep(1500);
    await up(60);
    await sleep(800);
    const screen = await p.eval(`document.querySelector('${PANE}').clientHeight`);
    await p.eval(`(() => { const t = document.querySelector('${PANE}'), first = window.__first = {}, start = new Set([...t.querySelectorAll('.bubble-img img')].map((i) => i.closest('.msg-user').dataset.seq));
      const look = () => { if (window.__first !== first) return; const top = t.getBoundingClientRect().top; for (const i of t.querySelectorAll('.bubble-img img')) { const m = i.closest('.msg-user'); if (!start.has(m.dataset.seq)) first[m.dataset.seq] ??= Math.round(top - i.closest('.item').getBoundingClientRect().bottom); } requestAnimationFrame(look); };
      look(); })()`);
    while (await up(60)) await sleep(50);
    const ahead = Object.values(await p.eval(`(() => { const f = window.__first; window.__first = null; return f; })()`));
    check(ahead.length > 3 && Math.min(...ahead) > 1.2 * screen && Math.max(...ahead) < 1.6 * screen, "about one and a half screens before it is seen", { ahead, screen });
  }

  if (!INSIDE) {
    console.log("— a slow line: what is looked at comes first");
    const turns = [];
    for (let n = 0; n < 16; n++) turns.push({ q: `Slow bed ${n}: what grows here?`, answer: words(3), sent: await sent(n) });
    await mock("/__mock/file-pace", { ms: 1300, line: true });
    await open(await draw("Slow", turns));
    await p.waitFor(`document.querySelectorAll('${PANE} .msg-user').length === 16`, 15000);
    await p.waitFor(shown.replace(".bubble-img img", ".item:has(.bubble-img img) img"), 15000);
    // Every photo of the chat: whether it is here, and whether any of it is in view.
    const photos = () => p.eval(`(() => { const t = document.querySelector('${PANE}').getBoundingClientRect(); return [...document.querySelectorAll('${PANE} .bubble-img')].map((e) => { const r = e.getBoundingClientRect(); return { here: !!e.querySelector('img')?.naturalWidth, seen: r.bottom > t.top && r.top < t.bottom }; }); })()`);
    const screen = await p.eval(`document.querySelector('${PANE}').clientHeight`);
    for (let n = 0; n < 5; n++) { await up(0.8 * screen); await sleep(180); }
    const before = await photos();
    let now = before;
    for (let n = 0; n < 200 && now.some((x) => x.seen && !x.here); n++) { await sleep(60); now = await photos(); }
    const others = now.filter((x, i) => x.here && !before[i].here && !x.seen).length;
    check(before.some((x) => x.seen && !x.here) && now.every((x) => !x.seen || x.here) && others <= 1, "gone up fast, the photos in view are here before those gone past", { others, before: before.map((x) => +x.here + (x.seen ? "*" : "")).join(" "), now: now.map((x) => +x.here + (x.seen ? "*" : "")).join(" ") });
    // Somebody presses one that isn't here yet while another is on its way.
    const from = await last();
    await up(2 * screen);
    await sleep(500);
    const waits = await asked(from);
    await p.eval(`(() => { const t = document.querySelector('${PANE}').getBoundingClientRect(); [...document.querySelectorAll('${PANE} .bubble-img')].find((e) => !e.querySelector('img')?.naturalWidth && e.getBoundingClientRect().top < t.top - 40)?.click(); })()`);
    await p.waitFor(`document.querySelector('.lightbox-view')`, 5000);
    await sleep(400);
    check((await asked(from)) > waits, "one that is pressed is asked for at once, with another on its way", { waits, then: await asked(from) });
    await p.key("Escape", "Escape", 0, 27);
    await mock("/__mock/file-pace", {});
  }

  console.log("— the viewer opened while photos are on their way");
  const three = [];
  for (let n = 0; n < 3; n++) three.push({ q: `Bed ${n}?`, answer: "Basil.", sent: await sent(n) });
  await mock("/__mock/file-pace", { ms: 1500 });
  await open(await draw("Names", three));
  await p.waitFor(`document.querySelectorAll('${PANE} .bubble-img').length === 3`, 8000);
  await p.waitFor(`document.querySelectorAll('${PANE} .bubble-img [data-name]').length === 3`, 1000).catch(() => {});
  await saves();
  await p.eval(`document.querySelectorAll('${PANE} .bubble-img')[1].click()`);
  await p.waitFor(`document.querySelector('.lb-save')`, 5000);
  // Pressed at once: it is saved when it is here, or the button says that it can't be pressed yet.
  const could = await p.eval(`(() => { const b = document.querySelector('.lb-save'), could = !b.disabled; b.click(); return could; })()`);
  await p.waitFor(`document.querySelector('.lightbox-view .lb-img.ready')`, 10000);
  await sleep(600);
  check(!could || (await p.eval(`window.__saved.length`)) === 1, "Save pressed before it is here isn't lost", { could, saved: await p.eval(`window.__saved`) });
  await p.eval(`(() => { window.__saved = []; document.querySelector('.lb-save').click(); })()`);
  await p.waitFor(`window.__saved.length`, 5000);
  const name = await p.eval(`window.__saved[0]`);
  check(name === "bed-1.jpg", "…and it is saved under its own name", name);
  await p.key("Escape", "Escape", 0, 27);
  await mock("/__mock/file-pace", {});

  console.log("— Edit, the app opened anew, and the X before the photo is there again");
  const e = await draw("Edit", [{ q: "What grows here?", answer: "Basil.", sent: await sent(5) }]);
  await open(e);
  await p.waitFor(`document.querySelector('${PANE} .bubble-img img')?.naturalWidth`, 10000);
  await p.eval(`__mod('lib/rewindAction.ts').then((m) => m.editMessage({ sessionId: '${e}', seq: Number(document.querySelector('${PANE} .msg-user').dataset.seq), paneId: null }))`);
  await p.waitFor(`document.querySelector('.pane.focused .editing')`, 5000);
  await sleep(900);
  await mock("/__mock/file-pace", { ms: 3000 });
  const from = await last();
  await p.reload(500);
  await p.waitFor(`document.querySelector('.pane.focused .editing') && document.querySelector('${PANE} .msg-user')`, 20000);
  for (let n = 0; !INSIDE && n < 40 && !(await asked(from)); n++) await sleep(50);
  await p.eval(`document.querySelector('.pane.focused .editing button').click()`);
  await p.waitFor(`!document.querySelector('.pane.focused .editing')`, 4000);
  await sleep(4500);
  const left = await p.eval(`__mod('lib/workspace.ts').then((w) => w.composerAttachments(w.draftIdentity(w.workspace.focused())).map((a) => a.name))`);
  check(left.length === 0, "the message box is as it was before: empty", left);
  await mock("/__mock/file-pace", {});

  console.log("— a photo that couldn't come for a while");
  const talk = Array.from({ length: 12 }, (_, n) => ({ q: `Question ${n}?`, answer: words(12) }));
  const lost = async (title) => {
    // (Its first try and the four after it take 14 seconds.)
    await mock("/__mock/file-pace", { fail: 1000, code: "internal", message: "the disk was busy" });
    await open(await draw(title, [...talk, { q: "What grows here?", answer: "Basil.", sent: await sent(7) }]));
    await p.waitFor(`document.querySelector('${PANE} .bubble-img')`, 10000);
    await sleep(17000);
    const waits = await p.eval(`({ here: ${shown}, signs: document.querySelectorAll('${PANE} .bubble-img .tess').length })`);
    await mock("/__mock/file-pace", {});
    return waits;
  };
  const waits = await lost("Lost");
  if (!INSIDE) check(!waits.here && waits.signs === 0, "its frame stands there and doesn't say that it is on its way", waits);
  await p.shot(`${SHOTS}/pictures-late-lost.png`);
  for (let n = 0; n < 200 && (await up(400)); n++) await sleep(20);
  await sleep(800);
  await p.eval(`(() => { const t = document.querySelector('${PANE}'); t.scrollTop = t.scrollHeight; })()`);
  await sleep(3000);
  check(await p.eval(shown), "the server has it again, somebody comes back to it: it is there", await p.eval(`document.querySelector('${PANE} .bubble-img').innerHTML`));
  await lost("Lost again");
  await mock("/__mock/drop", {});
  await p.waitFor(shown, 15000).catch(() => {});
  check(await p.eval(shown), "the connection returns: it is there", await p.eval(`document.querySelector('${PANE} .bubble-img').innerHTML`));

  check(p.errors.length === 0, "no errors", p.errors);
  await p.close();
  finish();
});
