// A phone in a long chat with twenty photos of mine: its earlier pages, the rows that are skipped and the photos all come while
// somebody goes through it. (Each by itself is looked at in history-paging, pages-and-marks and pictures-late.)
//  1. Thrown up fast over several pages, the photos slow: once the page rests, nothing that comes moves what is read.
//  2. The phone is unfolded in the middle and folded again: the same words stand there.
//  3. The connection goes and comes back: the photos that were here stand there, none is asked for again, nothing moves.
//  4. A message is sent from there: the chat goes to its end.
//  5. A computer: Edit on a message with a photo, its tile closed, the chat opened again: the photo is in the message box once.
// Synthetic content only.
import { SHOTS, check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";

const PANE = ".pane.focused .transcript", T = `document.querySelector('${PANE}')`, TILE = `document.querySelector('.pane.focused')`, TURNS = 180;
/** A photo as heavy as one: its grain doesn't compress. */
const photo = (w, h, label) => `(() => { const c = document.createElement('canvas'); c.width = ${w}; c.height = ${h}; const g = c.getContext('2d'), d = g.createImageData(${w}, ${h}); let n = ${w * h + label.length}; for (let i = 0; i < d.data.length; i += 4) { n = (n * 1103515245 + 12345) & 0x7fffffff; d.data[i] = 90 + (n >> 16) % 80; d.data[i + 1] = 110 + (n >> 18) % 60; d.data[i + 2] = 70 + (n >> 20) % 50; d.data[i + 3] = 255; } g.putImageData(d, 0, 0); g.fillStyle = '#fff'; g.font = 'bold ' + ${h} / 6 + 'px sans-serif'; g.fillText('${label}', ${w} * .06, ${h} * .3); return c.toDataURL('image/jpeg', .8).split(',')[1]; })()`;
const words = (n) => "The soil is dry at the left edge, and the basil wants water in the evening. ".repeat(n);
const draw = (title, turns) => mock("/__mock/draw-chat", { title, turns }).then((s) => s.session.id);
const pieces = async () => (await mock("/__mock/requests")).filter((r) => r.method === "read_shared_file");

/** Once a throw is over and the page has stood still for a moment. */
const rests = (p) => p.eval(`new Promise((done) => { const t = ${T}; let at = t.scrollTop, since = performance.now(); (function look() { if (t.scrollTop !== at || t.hasAttribute('data-scrolls')) { at = t.scrollTop; since = performance.now(); } if (performance.now() - since > 250) done(at); else requestAnimationFrame(look); })(); })`);
/** The first words in view: what somebody reads, and how far under the top of its tile they stand. */
const mark = (p) => p.eval(`(() => { const t = ${T}, b = t.getBoundingClientRect(); for (let y = b.top + 2; y < b.bottom; y += 8) { const el = document.elementFromPoint(b.left + b.width / 2, y)?.closest('.msg-assistant p, .bubble-text'); if (el && t.contains(el)) { window.__mark = { el, words: el.textContent.slice(0, 40), at: el.getBoundingClientRect().top - ${TILE}.getBoundingClientRect().top }; return window.__mark.words; } } return null; })()`);
/** The next long paragraph is brought under the upper edge of the view, by a turn of the wheel: its second line is the first in view. */
const cut = (p) => p.eval(`(() => { const t = ${T}, b = t.getBoundingClientRect(), el = [...t.querySelectorAll('.msg-assistant p')].find((e) => { const r = e.getClientRects()[0]; return r && r.top > b.top + 200 && r.height > 80; }); if (!el) return null; t.dispatchEvent(new WheelEvent('wheel', { deltaY: 40, bubbles: true })); t.scrollTop += el.getBoundingClientRect().top - b.top + 24; window.__mark = { el, words: el.textContent.slice(0, 40), at: el.getBoundingClientRect().top - ${TILE}.getBoundingClientRect().top }; return window.__mark.words; })()`);
/** How far those words moved within `ms`, in every frame as it was painted, and what came meanwhile. */
const holds = (p, ms) => p.eval(`new Promise((done) => { const t = ${T}, m = window.__mark, now = () => [t.querySelectorAll('.bubble-img img').length, t.querySelectorAll('.item').length], was = now(), start = performance.now(); let worst = 0, frames = 0, lost = false;
  __paints(() => { if (m.el.isConnected) worst = Math.max(worst, Math.abs(m.el.getBoundingClientRect().top - ${TILE}.getBoundingClientRect().top - m.at)); else lost = true; frames++; if (performance.now() - start < ${ms}) return false; const [photos, rows] = now(); done({ words: m.words, worst: Math.round(worst * 10) / 10, frames, lost, photos: photos - was[0], rows: rows - was[1] }); return true; }); })`);
const still = (r) => r.frames > 5 && !r.lost && r.worst <= 1;
async function throwUp(p) {
  const g = await p.eval(`(() => { const r = ${T}.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 4), y: Math.round(r.top + 60), by: Math.round(r.height - 140) }; })()`);
  await p.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: g.x, y: g.y }] });
  for (let k = 1; k <= 6; k++) {
    await p.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: g.x, y: g.y + Math.round((g.by * k) / 6) }] });
    await sleep(8);
  }
  await p.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

async function phone() {
  const p = await device();
  await p.viewport(412, 915, true, 2.625);
  await signIn(p, "Long chat");
  const turns = [];
  for (let n = 0; n < TURNS; n++) turns.push({
    q: `Bed ${n}: what grows here?`,
    answer: [1, 2, 3].slice(0, 1 + (n % 3)).map((k) => `Answer ${n}, part ${k}. ${words(2 + ((n * 7 + k) % 5))}`).join("\n\n"),
    ...(n % 9 === 4 && { sent: [{ name: `bed-${n}.jpg`, mime: "image/jpeg", picture: true, data: await p.eval(photo(300 + n, 400 + (n % 5) * 60, `BED ${n}`)) }] }),
  });
  await p.eval(`__mod('lib/workspace.ts').then((m) => { m.openSession('${await draw("Twenty photos", turns)}', { pane: m.workspace.focused() }); })`);
  await p.waitFor(`document.querySelector('${PANE} .msg-assistant')`, 20000);
  await sleep(1500);
  const opened = await p.eval(`${T}.querySelectorAll('.item').length`);

  console.log("— thrown up fast, the photos slow");
  await mock("/__mock/file-pace", { ms: 900 });
  const looks = [];
  for (let n = 0; n < 16; n++) {
    for (let k = 0; k < 3; k++) { await throwUp(p); await sleep(150); }
    await rests(p);
    if (await mark(p)) looks.push(await holds(p, 1500));
    if (await p.eval(`${T}.scrollTop <= 0 && !${T}.querySelector('.load-more')`)) break;
  }
  const rows = await p.eval(`${T}.querySelectorAll('.item').length`), sum = (k) => looks.reduce((n, l) => n + l[k], 0);
  console.log("looks:", JSON.stringify(looks.map((l) => [l.words.split(".")[0], l.worst, l.photos, l.rows])));
  check(rows > opened + 100 && sum("photos") > 0, "several pages were gone through, and photos came while it was read", { opened, rows, photos: sum("photos"), pages: sum("rows") });
  check(looks.length > 3 && looks.every(still), "what is read stays where it is, whatever comes over and under it", looks.filter((l) => !still(l)));
  await mock("/__mock/file-pace", {});

  console.log("— unfolded in the middle, folded again");
  // (Not at the very beginning: there is nothing over it that could move it.)
  await p.eval(`(() => { const t = ${T}; t.dispatchEvent(new WheelEvent('wheel', { deltaY: 300, bubbles: true })); t.scrollTop = t.scrollHeight * .4; })()`);
  await rests(p);
  const read = await cut(p);
  await rests(p);
  await sleep(1500);
  const before = await p.eval(`window.__mark.el.getBoundingClientRect().top - ${TILE}.getBoundingClientRect().top - window.__mark.at`);
  check(read && Math.abs(before) <= 1, "a paragraph is cut by the upper edge of the view", { read, before });
  for (const [name, w, h] of [["unfolded", 841, 701], ["folded again", 412, 915]]) {
    await p.viewport(w, h, true, 2.625);
    await sleep(1200);
    const at = await p.eval(`(() => { const m = window.__mark, el = m.el.isConnected ? m.el : [...${T}.querySelectorAll('.msg-assistant p')].find((e) => e.textContent.startsWith(m.words)); return el ? { off: Math.round((el.getBoundingClientRect().top - ${TILE}.getBoundingClientRect().top - m.at) * 10) / 10, drawnAnew: el !== m.el } : null; })()`);
    check(at && Math.abs(at.off) <= 2, `${name}: the same words stand at the top`, { read, at });
    await p.shot(`${SHOTS}/long-chat-${name.split(" ")[0]}.png`);
  }

  console.log("— the connection goes and comes back");
  await sleep(1500);
  const had = new Set((await pieces()).map((r) => r.file)), from = (await mock("/__mock/requests")).at(-1)?.id ?? 0;
  const photos = () => p.eval(`[...${T}.querySelectorAll('.bubble-img img')].filter((i) => i.naturalWidth).length`);
  const were = await photos();
  await mark(p);
  const watched = holds(p, 6000);
  await sleep(300);
  await mock("/__mock/drop", {});
  const back = await watched;
  await p.waitFor(`__mod('lib/store.ts').then((s) => s.state.conn.state === 'connected')`, 15000);
  const again = (await pieces()).filter((r) => r.id > from && had.has(r.file)), are = await photos();
  check(still(back), "what is read stays where it is", back);
  check(were > 0 && are >= were && again.length === 0, "the photos that were here are there, and none was asked for again", { were, are, again: again.map((r) => r.file) });

  console.log("— a message sent from there");
  await p.eval(`document.querySelector('.pane.focused .composer textarea').focus()`);
  await p.type("Thank you, that is all.");
  await p.eval(`document.querySelector('.pane.focused .send-btn').click()`);
  await p.waitFor(`[...${T}.querySelectorAll('.msg-user')].at(-1)?.textContent.includes('that is all')`, 8000);
  await sleep(1500);
  const end = await p.eval(`(() => { const t = ${T}, m = [...t.querySelectorAll('.msg-user')].at(-1).getBoundingClientRect(), b = t.getBoundingClientRect(); return { top: Math.round(m.top - b.top), height: Math.round(b.height), reading: t.hasAttribute('data-reading') }; })()`);
  check(end.top >= -1 && end.top < end.height && !end.reading, "the chat is at its end, my message in view", end);
  await p.shot(`${SHOTS}/long-chat-sent.png`);
  check(p.errors.length === 0, "no page errors", p.errors.slice(0, 3));
  await p.close();
}

async function computer() {
  console.log("— a computer: Edit, its tile closed, the chat opened again");
  const p = await device();
  await p.viewport(1440, 900, false, 1);
  await signIn(p, "Two tiles");
  const chat = await draw("Edit here", [{ q: "What grows here?", answer: "Basil.", sent: [{ name: "bed-1.jpg", mime: "image/jpeg", picture: true, data: await p.eval(photo(320, 400, "BED 1")) }] }]);
  const other = await draw("Beside it", [{ q: "And here?", answer: "Chard." }]);
  const tile = (id) => `document.querySelector('[data-pane-id="${id}"]')`;
  const boxed = (id) => p.eval(`__mod('lib/workspace.ts').then((w) => w.composerAttachments(w.draftIdentity('${id}')).map((a) => a.name))`);
  const first = await p.eval(`__mod('lib/workspace.ts').then((w) => { const a = w.openSession('${chat}', { pane: w.workspace.focused() }); w.openSession('${other}', { beside: true }); return a; })`);
  await p.waitFor(`${tile(first)}?.querySelector('.msg-user .bubble-img img')?.naturalWidth`, 15000);
  await p.eval(`__mod('lib/rewindAction.ts').then((m) => m.editMessage({ sessionId: '${chat}', seq: Number(${tile(first)}.querySelector('.msg-user').dataset.seq), paneId: '${first}' }))`);
  await p.waitFor(`${tile(first)}?.querySelector('.editing')`, 5000);
  await sleep(600);
  const one = await boxed(first);
  check(one.length === 1, "Edit: its photo is in the message box", one);
  const next = await p.eval(`__mod('lib/workspace.ts').then((w) => { w.closePane('${first}'); return new Promise((r) => setTimeout(() => r(w.openSession('${chat}', { newPane: true })), 500)); })`);
  await p.waitFor(`${tile(next)}?.querySelector('.editing')`, 10000);
  await sleep(800);
  const now = await boxed(next);
  await p.shot(`${SHOTS}/long-chat-edit-again.png`);
  check(now.length === 1, "the tile closed and the chat opened again: it is there once", now);
  check(p.errors.length === 0, "no page errors", p.errors.slice(0, 3));
  await p.close();
}

run(async () => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  await phone();
  await computer();
  finish();
});
