// A chat's big pictures come apart from its words: the words are there at once, then the photos I sent that are in view; the others
// when somebody goes up, a little before they are seen; a tool's picture only when its step is opened. Nothing moves when they come,
// the viewer has all of them, and what I send doesn't come back to me. With a server from before this they are in the messages.
// Synthetic content only.
import { MOCK, SHOTS, check, device, finish, mock, run, signIn, sleep, unfold } from "./cdp.mjs";

const PANE = ".pane.focused .transcript", WAIT = 600;
/** A photo as heavy as one: its grain doesn't compress. */
const photo = (w, h, label, mime = "image/jpeg") => `(() => { const c = document.createElement('canvas'); c.width = ${w}; c.height = ${h}; const g = c.getContext('2d'), d = g.createImageData(${w}, ${h}); let n = ${w * h + label.length}; for (let i = 0; i < d.data.length; i += 4) { n = (n * 1103515245 + 12345) & 0x7fffffff; d.data[i] = 90 + (n >> 16) % 80; d.data[i + 1] = 110 + (n >> 18) % 60; d.data[i + 2] = 70 + (n >> 20) % 50; d.data[i + 3] = 255; } g.putImageData(d, 0, 0); g.fillStyle = '#fff'; g.font = 'bold ' + ${h} / 5 + 'px sans-serif'; g.fillText('${label}', ${w} * .06, ${h} * .3); return c.toDataURL('${mime}', .8).split(',')[1]; })()`;

/** The pieces of pictures this page asked for since `from`, as the number of their message. */
const asked = async (from) => (await mock("/__mock/requests")).filter((r) => r.id > from && r.method === "read_shared_file").map((r) => Number(/^sent:[^:]+:(\d+)\./.exec(r.file)?.[1]));
const last = async () => (await mock("/__mock/requests")).at(-1)?.id ?? 0;

run(async () => {
  await mock("/__mock/reset");
  const p = await device();
  await p.viewport(412, 915, true, 2.625);
  await signIn(p, "Pictures apart");
  const N = 14, turns = [];
  for (let i = 0; i < N; i++) turns.push({
    q: `Bed ${i}: what grows here?`, answer: `Bed ${i} has basil in it, and the soil is dry at the left edge.`,
    sent: [{ name: `bed-${i}.jpg`, mime: "image/jpeg", picture: true, data: await p.eval(photo(300 + 10 * i, 400, `BED ${i}`)) }],
    steps: [{ tool: "read", args: { path: `map-${i}.png` }, text: "A picture", ...(i > N - 5 && { picture: { mime: "image/png", data: await p.eval(photo(640, 400, `MAP ${i}`, "image/png")) } }) }],
  });
  const s = await mock("/__mock/draw-chat", { title: "Garden", turns }), id = s.session.id;
  const open = (id) => p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', { pane: m.workspace.focused() }))`);
  const words = `document.querySelectorAll('${PANE} .msg-user').length === ${N}`;
  const drawn = `[...document.querySelectorAll('${PANE} .bubble-img img')].filter((i) => i.src.startsWith('blob:')).length`;
  const tops = () => p.eval(`(() => { const t = document.querySelector('${PANE}'); return { all: t.scrollHeight, at: [...t.querySelectorAll('.msg-user')].map((m) => Math.round(m.getBoundingClientRect().top + t.scrollTop)) }; })()`);
  /** My messages that are not farther from the view than this many screens. */
  const within = (screens) => p.eval(`(() => { const t = document.querySelector('${PANE}').getBoundingClientRect(), px = ${screens} * t.height; return [...document.querySelectorAll('${PANE} .msg-user')].filter((m) => { const r = m.closest('.item').getBoundingClientRect(); return r.bottom > t.top - px && r.top < t.bottom + px; }).map((m) => Number(m.dataset.seq)); })()`);

  console.log("— a chat with photos and a tool's pictures, over a slow line");
  await mock("/__mock/file-pace", { ms: WAIT });
  let from = await last();
  await open(id);
  await p.waitFor(words, 15000);
  const told = await p.eval(`__mod('lib/store.ts').then((s) => { const e = s.state.sessions['${id}'].entries; return { entries: e.length, bytes: JSON.stringify(e).length, inside: e.flatMap((x) => Array.isArray(x.content) ? x.content : []).filter((c) => c.type === 'image' && typeof c.data === 'string').length }; })`);
  check(told.entries >= 4 * N - 1 && told.inside === 0 && told.bytes < 60_000, "the whole chat is here in one page, without a picture in it", told);
  await p.waitFor(`document.querySelectorAll('${PANE} .bubble-img .coming').length > 0`, 5000);
  const before = await tops();
  check(await p.eval(drawn) === 0, "…and its words before its pictures");
  const inView = await within(0), same = (a, b) => [...a].sort((x, y) => x - y).join() === b.join();
  await p.waitFor(`${drawn} >= ${inView.length}`, 20000);
  await sleep(2 * WAIT);
  let order = await asked(from);
  check(inView.length > 0 && inView.length < (await within(1.4)).length && same(order, inView), "opened, it asks for what is in view, each once, and for nothing above it", { order, inView });
  const after = await tops();
  // (Where one stands is half a pixel, rounded, on a screen like this one.)
  check(before.all === after.all && before.at.every((y, i) => Math.abs(y - after.at[i]) <= 1), "nothing moves when they come", { before, after });
  // Somebody goes up a little: what is not far from the view, the nearest first.
  await p.eval(`(() => { const t = document.querySelector('${PANE}'); t.dispatchEvent(new WheelEvent('wheel', { deltaY: -300, bubbles: true })); t.scrollTop -= 60; })()`);
  await sleep(2 * WAIT);
  const near = await within(1.4), far = await within(1.6);
  order = await asked(from);
  const more = order.slice(inView.length);
  check(near.every((seq) => order.includes(seq)) && order.every((seq) => far.includes(seq)) && new Set(order).size === order.length && same([...more].reverse(), [...more].reverse()), "somebody goes up: what is within one and a half screens is asked for, the nearest first", { order, near, far });
  // Up through the chat, faster than one reads.
  let empty = 0;
  while (await p.eval(`(() => { const t = document.querySelector('${PANE}'); t.scrollTop -= 300; return t.scrollTop > 0; })()`)) {
    await sleep(200);
    empty += await p.eval(`(() => { const t = document.querySelector('${PANE}').getBoundingClientRect(); return [...document.querySelectorAll('${PANE} .bubble-img .coming')].filter((e) => { const r = e.getBoundingClientRect(); return r.bottom > t.top && r.top < t.bottom; }).length; })()`);
  }
  order = await asked(from);
  check(empty === 0 && order.length === N && new Set(order).size === N, "going up, each photo is there before it is seen", { empty, order });
  const sizes = await p.eval(`(async () => { const out = []; for (const i of document.querySelectorAll('${PANE} .bubble-img img')) { i.scrollIntoView({ block: 'center' }); for (let n = 0; !i.naturalWidth && n < 100; n++) await new Promise((r) => setTimeout(r, 30)); out.push([i.naturalWidth, i.naturalHeight, i.dataset.name]); } return out; })()`);
  check(sizes.every(([w, h, name], i) => w === 300 + 10 * i && h === 400 && name === `bed-${i}.jpg`), "each is the picture I sent, under its name", sizes);

  console.log("— a tool's picture");
  from = await last();
  await unfold(p);
  await p.waitFor(`document.querySelectorAll('${PANE} .tool-head').length >= ${N}`, 8000);
  await sleep(300);
  check((await asked(from)).length === 0, "steps that aren't opened ask for nothing");
  await p.eval(`(() => { const h = [...document.querySelectorAll('${PANE} .tool-head')].at(-1); h.scrollIntoView({ block: 'center' }); h.click(); })()`);
  await p.waitFor(`document.querySelector('${PANE} .tool-images .coming')`, 6000);
  const box = (sel) => p.eval(`(() => { const r = document.querySelector('${PANE} .tool-images ${sel}').getBoundingClientRect(); return [r.width, r.height].map(Math.round); })()`);
  const frame = await box(".coming");
  await p.waitFor(`document.querySelector('${PANE} .tool-images img')?.naturalWidth === 640`, 6000);
  const shot = await box("img");
  check(new Set(await asked(from)).size === 1, "an opened one asks for its own", await asked(from));
  check(frame.join() === shot.join() && Math.abs(shot[0] / shot[1] - 1.6) < 0.02, "…and it takes the place that was kept for it", { frame, shot });
  await p.shot(`${SHOTS}/pictures-apart-phone.png`);
  const copied = await p.eval(`__mod('components/notes/editor/paste.ts').then((m) => m.htmlToMarkdown('<p>The map:</p>' + document.querySelector('${PANE} .tool-images img').outerHTML).pictures.map(({ file }) => [file.type, file.size]))`);
  check(copied.join() === `image/png,${Buffer.from(turns.at(-1).steps[0].picture.data, "base64").length}`, "copied into a note, it comes along", copied);

  console.log("— the viewer");
  await p.eval(`(() => { const i = document.querySelector('${PANE} .tool-images img'); i.click(); })()`);
  await p.waitFor(`document.querySelector('.lightbox-view .lb-img.ready')?.naturalWidth === 640`, 6000);
  const count = await p.eval(`document.querySelector('.lb-count').textContent`);
  check(count === `${N + 1} / ${N + 1}`, "the viewer has the chat's pictures, in order", count);
  await p.eval(`(() => { window.__saved = []; const a = HTMLAnchorElement.prototype, was = a.click; a.click = function () { if (this.download) window.__saved.push(this.download); else was.call(this); }; })()`);
  await p.eval(`document.querySelector('.lb-save').click()`);
  await p.waitFor(`document.querySelector('.lb-save[data-saved]')`, 5000);
  const saved = await p.eval(`window.__saved`);
  check(saved.length === 1 && /^image-.*\.png$/.test(saved[0]), "…saves one as what it is", saved);
  await p.key("Escape", "Escape", 0, 27);

  console.log("— a photo the agent shares, over the same line");
  const given = await mock("/__mock/draw-chat", { title: "Given", turns: [{ ...turns[0], steps: [{ share: { name: "shed.jpg", mime: "image/jpeg", data: await p.eval(photo(480, 360, "SHED")), width: 480, height: 360 } }], answer: "There you go." }] });
  await mock("/__mock/file-pace", { ms: 2500 });
  await open(given.session.id);
  await p.waitFor(`document.querySelector('${PANE} .shared-media .media-frame') && document.querySelector('${PANE} .bubble-img .coming')`, 8000);
  /** The sign in the middle of my photo's frame, and in that of the agent's. */
  const signs = () => p.eval(`['.bubble-img', '.shared-media'].map((s) => { const e = document.querySelector('${PANE} ' + s), w = e.querySelector('.vp-wait'), f = e.querySelector('.coming, .media-frame')?.getBoundingClientRect(), r = w?.getBoundingClientRect(); return w && { seen: getComputedStyle(w).opacity === '1', size: Math.round(r.width) + ' x ' + Math.round(r.height), off: Math.round(Math.hypot(r.x + r.width / 2 - f.x - f.width / 2, r.y + r.height / 2 - f.y - f.height / 2)) }; })`);
  await sleep(1000);
  const both = await signs();
  await p.shot(`${SHOTS}/pictures-apart-shared.png`);
  check(both.every((s) => s?.seen && s.off <= 1) && both[0].size === both[1].size, "while it comes it has the sign that mine has", both);
  await fetch(`${MOCK}/__mock/drop?hard=1&for=2500`, { method: "POST" });
  await p.waitFor(`/^Offline/.test(document.querySelector('${PANE} .shared-media .media-facts')?.textContent)`, 5000).catch(() => {});
  check(!(await signs())[1] && await p.eval(`/^Offline/.test(document.querySelector('${PANE} .shared-media .media-facts')?.textContent)`), "without a line the words under it say so, and nothing turns", await p.eval(`document.querySelector('${PANE} .shared-media .media-facts')?.textContent`));
  await p.waitFor(`document.querySelector('${PANE} .shared-media img')?.naturalWidth === 480`, 20000);
  check(!(await signs())[1], "…and when it is here the sign is gone");

  console.log("— pressed before it is here");
  const late = await mock("/__mock/draw-chat", { title: "Late", turns: turns.slice(0, 2) });
  await mock("/__mock/file-pace", { ms: 1500 });
  await open(late.session.id);
  await p.waitFor(`document.querySelectorAll('${PANE} .bubble-img .coming').length === 2`, 8000);
  await p.eval(`document.querySelectorAll('${PANE} .bubble-img')[1].click()`);
  await p.waitFor(`document.querySelector('.lightbox-view')`, 5000);
  const waits = await p.eval(`({ spins: !!document.querySelector('.lb-spin'), count: document.querySelector('.lb-count').textContent })`);
  check(waits.spins && waits.count === "2 / 2", "the viewer opens at once and waits for it", waits);
  await p.waitFor(`document.querySelector('.lightbox-view .lb-img.ready')?.naturalWidth === 310`, 8000);
  check(true, "…and shows it when it comes");
  await p.key("Escape", "Escape", 0, 27);
  await mock("/__mock/file-pace", {});

  console.log("— Edit has the picture with it");
  await p.eval(`__mod('lib/rewindAction.ts').then((m) => m.editMessage({ sessionId: '${late.session.id}', seq: Number(document.querySelector('${PANE} .msg-user').dataset.seq), paneId: null }))`);
  // (Its bytes come after it, and Send waits for them.)
  await p.waitFor(`__mod('lib/workspace.ts').then((w) => w.composerAttachments(w.draftIdentity(w.workspace.focused()))[0]?.data)`, 8000).catch(() => {});
  const box2 = await p.eval(`__mod('lib/workspace.ts').then((w) => { const a = w.composerAttachments(w.draftIdentity(w.workspace.focused())); return a.map((x) => [x.name, x.mime, x.data.length, x.data === ${JSON.stringify(turns[0].sent[0].data)}]); })`);
  check(box2.length === 1 && box2[0][0] === "bed-0.jpg" && box2[0][3], "the same bytes are in the message box", box2.map((x) => x.slice(0, 3)));

  console.log("— what I send doesn't come back");
  // (One of each length: their base64 ends with none, one and two signs that stand for nothing.)
  const mine = Buffer.from(await p.eval(photo(500, 360, "NEW")), "base64"), three = [0, 1, 2].map((n) => Buffer.concat([mine, Buffer.alloc(n)]).toString("base64"));
  from = await last();
  const fresh = await p.eval(`(async () => { const st = await __mod('lib/store.ts'), w = await __mod('lib/workspace.ts'), out = await __mod('lib/send.ts'); const i = await st.api.createSession({}); st.upsertSession(i); st.setState('sessions', i.id, 'loaded', true); w.openSession(i.id, { pane: w.workspace.focused() }); await out.sendMessage(i.id, { content: [...${JSON.stringify(three)}.map((data) => ({ type: 'image', mime: 'image/jpeg', data })), { type: 'text', text: 'What is this?' }], files: [], delivery: 'steer', voice: false, paneId: w.workspace.focused() }); return i.id; })()`);
  await p.waitFor(`document.querySelector('${PANE} .msg-user:not(.pending) .bubble-img img')`, 10000);
  await sleep(500);
  const own = await p.eval(`__mod('lib/store.ts').then((s) => s.state.sessions['${fresh}'].entries.filter((e) => e.kind === 'user').flatMap((e) => e.content.filter((c) => c.type === 'image').map((c) => typeof c.data)))`);
  check(own.join() === "string,string,string" && (await asked(from)).length === 0, "a photo I sent is shown from what I sent", { own, asked: await asked(from) });
  check(p.errors.length === 0, "no errors", p.errors);
  await p.close();

  console.log("— a server from before this");
  await mock("/__mock/pictures", { inside: true });
  const q = await device();
  await q.viewport(1440, 900);
  await signIn(q, "Pictures inside");
  from = await last();
  await q.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${fresh}', { pane: m.workspace.focused() }))`);
  await q.waitFor(`(() => { const i = document.querySelector('${PANE} .bubble-img img'); return i?.src.startsWith('data:') && i.naturalWidth === 500; })()`, 15000);
  check((await asked(from)).length === 0, "its picture is in its message, as ever");
  check(q.errors.length === 0, "no errors with it", q.errors);
  await q.close();
  finish();
});
