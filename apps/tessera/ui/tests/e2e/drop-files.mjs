// A file dropped anywhere on a chat goes with the next message there. While it is dragged a thin frame is around the
// tile that takes it, that one becomes the active one, and the cursor is in its box. Beside a chat nothing happens: the
// window doesn't leave the app for the file.
import { SHOTS, check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";

const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => { ${js} })`);
/** A file dragged over the middle of `sel` (and let go there); what the page did with it. */
const drag = (p, sel, { drop = true, from } = {}) => p.eval(`(() => {
  const dt = new DataTransfer();
  dt.items.add(new File(['beds, water\\n1, 3'], 'watering.csv', { type: 'text/csv' }));
  const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
  const at = document.elementFromPoint(x, y);
  const fire = (type, el = at) => { const e = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, clientX: x, clientY: y }); el.dispatchEvent(e); return e.defaultPrevented; };
  ${from ? `fire('dragstart', document.querySelector(${JSON.stringify(from)}));` : ""}
  const over = fire('dragover');
  const framed = [...document.querySelectorAll('.takes-files')].map((e) => e.dataset.paneId), line = framed.length ? getComputedStyle(document.querySelector('.takes-files'), '::after').borderTopWidth : '';
  const took = ${drop} ? fire('drop') : undefined;
  ${from ? `fire('dragend', document.querySelector(${JSON.stringify(from)}));` : ""}
  return { over, framed, line, took, after: document.querySelectorAll('.takes-files').length };
})()`);
const files = (p, id) => ws(p, `return m.composerAttachments(m.draftIdentity('${id}')).map((a) => a.name)`);
const cursor = (p) => p.eval(`document.activeElement?.closest('.composer') ? document.activeElement.closest('[data-pane-id]').dataset.paneId : document.activeElement?.tagName`);

run(async () => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const p = await device();
  await p.viewport(1440, 900);
  await signIn(p, "Desktop");
  await ws(p, `m.openSession('ses_7d3a91e5c4b2', { pane: m.workspace.focused() })`);
  const left = await ws(p, `return m.workspace.focused()`);
  const right = await ws(p, `return m.openSession('ses_5a3e8f10c2d9', { beside: true })`);
  await p.waitFor(`document.querySelectorAll('.transcript [data-seq]').length > 2`);
  await p.waitFor(`performance.getEntriesByType('resource').some((r) => r.name.includes('fileDrop'))`);
  await sleep(700);
  const page = (id) => `[data-pane-id="${id}"] .transcript`;

  let got = await drag(p, page(left), { drop: false });
  check(got.over && got.framed.join() === left && got.line === "1px", "over a chat's text a thin frame is around its tile, and only that", got);
  await p.shot(`${SHOTS}/drop-files-frame.png`);
  await sleep(1200);
  check(!(await p.eval(`document.querySelector('.takes-files')`)), "dragged away it goes");
  got = await drag(p, page(left));
  await p.waitFor(`__mod('lib/workspace.ts').then((m) => m.composerAttachments(m.draftIdentity('${left}')).length === 1)`);
  check(got.took && !got.after && (await files(p, left)).join() === "watering.csv" && !(await files(p, right)).length, "let go there, it goes with the next message of that chat", [got, await files(p, left)]);
  await sleep(200);
  check((await ws(p, `return m.workspace.focused()`)) === left && (await cursor(p)) === left, "that tile is the active one, with the cursor in its box", await cursor(p));
  got = await drag(p, `[data-pane-id="${right}"] .composer`);
  await sleep(400);
  check(got.framed.join() === right && (await files(p, right)).join() === "watering.csv", "over the message box it is the same", [got, await files(p, right)]);

  got = await drag(p, ".sidebar");
  check(got.over && got.took && !got.framed.length, "beside a chat nothing takes it, and the window stays where it is", got);
  await ws(p, `m.openSession('ses_4b7d2e9a0c15', { pane: '${right}' })`);
  await sleep(500);
  got = await drag(p, page(left), { from: ".transcript [data-seq]" });
  await sleep(300);
  check(!got.framed.length && (await files(p, left)).length === 1, "what is dragged out of a chat is no file for it", [got, await files(p, left)]);

  const fresh = await ws(p, `return m.newChat({ beside: true })`);
  await sleep(500);
  got = await drag(p, `[data-pane-id="${fresh}"] .hero`);
  await sleep(400);
  check(got.framed.join() === fresh && (await files(p, fresh)).join() === "watering.csv", "a new chat takes it anywhere too", [got, await files(p, fresh)]);

  await finish([p]);
});
