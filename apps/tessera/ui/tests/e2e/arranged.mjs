// How tiles stand. A reload puts all of them back where they were, files, tables and terminals too: the same places and
// sizes, the same one over the whole screen, each file where one was reading; closed and brought back as well. What a
// chat opens stands beside that chat. On a very wide screen the automatic arrangement splits by the shape of the tiles,
// also one made in a small window, and what somebody arranged by hand stays. The ways to arrange them are small
// pictures with plain names in the mosaic's menu. A grip is in the middle of the two tiles it is between.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => { ${js} })`);
const until = async (p, what, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    const v = await p.eval(what).catch(() => null);
    if (v) return v;
  }
  return null;
};
const CHATS = ["ses_2b7e91c04d5a", "ses_7a1c5e93b2d0", "ses_9e41b7d05c2a", "ses_4b7d2e9a0c15", "ses_6f2c0a9d3e18", "ses_d4f0b7e21a93"];
/** Every tile: what it is, and where it stands. */
const tiles = (p) => p.eval(`(() => Object.fromEntries([...document.querySelectorAll('.pane')].filter((e) => e.getClientRects().length).map((e) => { const r = e.getBoundingClientRect(); return [e.dataset.paneId, [r.left, r.top, r.width, r.height].map(Math.round)]; })))()`);
const still = async (p) => {
  for (let was = "", i = 0; i < 40; i++) {
    const now = JSON.stringify(await tiles(p));
    if (now === was) return JSON.parse(now);
    was = now;
    await sleep(150);
  }
};
const same = (a, b, by = 1) => Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((id) => b[id]?.every((v, i) => Math.abs(v - a[id][i]) <= by));
/** Two tiles that share a side. */
const touch = ([ax, ay, aw, ah], [bx, by, bw, bh]) => {
  const over = (a, al, b, bl) => Math.min(a + al, b + bl) - Math.max(a, b);
  return (Math.abs(ax + aw - bx) < 14 || Math.abs(bx + bw - ax) < 14) ? over(ay, ah, by, bh) > 60 : (Math.abs(ay + ah - by) < 14 || Math.abs(by + bh - ay) < 14) && over(ax, aw, bx, bw) > 60;
};
const CODE = Array.from({ length: 900 }, (_, i) => `line ${i + 1} of the watering plan, with some words after it`).join("\n");
const SHEET = ["plant,bed,litres", ...Array.from({ length: 150 }, (_, i) => `Plant ${i + 1},${(i % 7) + 1},${(i * 3) % 11}`)].join("\n");
/** The first line in view of a file's text, the first row of its table. */
const read = (p) => p.eval(`(() => {
  const top = (box, rows) => { const y = box.getBoundingClientRect().top + 3; return [...rows].find((r) => r.getBoundingClientRect().bottom > y)?.textContent ?? null; };
  const code = document.querySelector('.file-tile .cm-scroller'), sheet = document.querySelector('.file-table');
  return { code: code && top(code, code.querySelectorAll('.cm-line')), sheet: sheet && top(sheet, sheet.querySelectorAll('tbody tr')) };
})()`);

run(async () => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const c = await wsClient("arranged");
  await c.rpc("set_terminal_settings", { settings: { access: "sandboxed", idle_minutes: 30 } });

  console.log("— a reload");
  const p = await device();
  await p.viewport(1440, 900);
  await signIn(p, "Computer");
  await ws(p, `m.openSession('${CHATS[0]}', { pane: m.workspace.focused() })`);
  await sleep(300);
  await ws(p, `m.openPane({ type: 'terminal', machine: null })`);
  await until(p, `document.querySelector('.term-tile .xterm-rows')?.textContent.includes('Welcome')`);
  for (const [name, text] of [["watering.log", CODE], ["plants.csv", SHEET]]) {
    await p.eval(`__mod('lib/fileOpen.ts').then((m) => m.openFileTile({ name: '${name}', text: ${JSON.stringify(text)} }))`);
    await sleep(300);
  }
  await until(p, `document.querySelector('.file-tile .cm-line') && document.querySelector('.file-table tr')`);
  const made = await still(p);
  check(Object.keys(made).length === 4 && Object.values(made).every(([, , w, h]) => w >= 240 && h >= 150), "a chat, a terminal, a log and a table stand there, none too small", made);
  // Arranged by hand: a grip is moved.
  const grip = await p.box(".divider");
  await p.down(grip.cx, grip.cy);
  for (let i = 1; i <= 6; i++) await p.move(grip.cx + i * 12, grip.cy + i * 12);
  await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: grip.cx + 72, y: grip.cy + 72, button: "left", clickCount: 1 });
  const hand = await still(p);
  check(!same(made, hand, 20), "one of them is made larger by hand", { made, hand });
  await p.eval(`(() => { document.querySelector('.file-tile .cm-scroller').scrollTop = 5400; document.querySelector('.file-table').scrollTop = 1700; })()`);
  await sleep(700);
  const before = await read(p);
  check(/^line \d{3}/.test(before.code) && /^Plant \d{2}/.test(before.sheet), "both files are read somewhere in the middle", before);
  await p.shot(`${SHOTS}/arranged-before.png`);
  const reload = async () => {
    await p.send("Page.reload");
    await sleep(1200);
    await until(p, `document.querySelector('.file-tile .cm-line') && document.querySelector('.file-table tr') && document.querySelector('.term-tile .xterm-rows')?.textContent.includes('Welcome')`, 15000);
    return still(p);
  };
  for (const time of ["once", "twice"]) {
    const after = await reload();
    check(same(hand, after), `reloaded ${time}: every tile stands where it stood, as large as it was`, { hand, after });
    const now = await read(p);
    check(now.code === before.code && now.sheet === before.sheet, "…and both files are open at the same place", { before, now });
  }
  await p.shot(`${SHOTS}/arranged-after.png`);
  const log = await p.eval(`document.querySelector('.file-tile .cm-scroller').closest('.pane').dataset.paneId`);
  await ws(p, `m.toggleMaximize('${log}')`);
  await sleep(500);
  const full = await still(p);
  await reload();
  check(same({ [log]: full[log] }, { [log]: (await tiles(p))[log] }) && (await ws(p, `return m.workspace.maximized()`)) === log, "the one that filled the screen fills it again", await tiles(p));
  await ws(p, `m.toggleMaximize('${log}')`);
  await still(p);
  await ws(p, `m.closePane('${log}')`);
  await sleep(500);
  await p.eval(`__mod('lib/reopen.ts').then((m) => m.reopenTile())`);
  await until(p, `document.querySelector('.file-tile .cm-line')`);
  const back = await still(p);
  check((await read(p)).code === before.code && Object.keys(back).length === 4, "a file closed and brought back is open at the same place", await read(p));

  console.log("— a note");
  const beds = (await c.rpc("save_note", { title: "Beds of the garden", content: Array.from({ length: 220 }, (_, i) => `Row ${i + 1} of the beds: what grew there, when it was watered, and how much of it there was in the end.`).join("\n\n") })).result.id;
  /** The first row in view, and how far it is from the edge. */
  const row = () => p.eval(`(() => {
    const box = document.querySelector('.note-tile .cm-scroller'), y = box?.getBoundingClientRect().top;
    const line = box?.clientHeight && [...box.querySelectorAll('.cm-line')].find((l) => l.textContent.trim() && l.getBoundingClientRect().bottom > y + 3);
    return line ? { row: line.textContent.match(/^Row \\d+/)?.[0], y: Math.round(line.getBoundingClientRect().top - y), top: Math.round(box.scrollTop) } : null;
  })()`);
  const near = (a, b) => !!a?.row && a.row === b?.row && Math.abs(a.y - b.y) <= 2;
  const again = async (there) => {
    await p.send("Page.reload");
    await sleep(1200);
    await until(p, `document.querySelector('${there}')`, 15000);
    await still(p);
  };
  await ws(p, `m.switchWorkspace(1)`);
  await p.eval(`__mod('lib/notes.ts').then((m) => m.openNote('${beds}'))`);
  await until(p, `document.querySelector('.note-tile .cm-line')`, 15000);
  await p.eval(`document.querySelector('.note-tile .cm-scroller').scrollTop = 4321`);
  await sleep(700);
  const written = await row();
  await again(".note-tile .cm-line");
  check(near(written, await row()) && written.top > 4000, "a note is open at the same row after a reload", { written, now: await row() });
  await ws(p, `m.switchWorkspace(0)`);
  await again(".file-tile .cm-line");
  await ws(p, `m.switchWorkspace(1)`);
  await still(p);
  check(near(written, await row()), "…also when its page wasn't the one on the screen", { written, now: await row() });
  await ws(p, `m.closePane(m.paneShowingNote('${beds}'))`);
  await p.viewport(1180, 900);
  await p.eval(`__mod('lib/reopen.ts').then((m) => m.reopenTile())`);
  await until(p, `document.querySelector('.note-tile .cm-line')`);
  await still(p);
  check((await row())?.row === written.row, "closed and brought back in a narrower window it is at that row", { written, now: await row() });
  await p.eval(`document.querySelector('.note-tile .cm-scroller').scrollTop = 0`);
  await sleep(700);
  await p.viewport(700, 900);
  await again(".note-tile .cm-line");
  check((await row())?.top === 0, "read from its top it opens with its title", await row());

  console.log("— a long table");
  await p.viewport(1440, 900);
  await ws(p, `m.switchWorkspace(2)`);
  const LONG = ["plant,bed,litres", ...Array.from({ length: 900 }, (_, i) => `Plant ${i + 1},${(i % 7) + 1},${(i * 3) % 11}`)].join("\n");
  await p.eval(`__mod('lib/fileOpen.ts').then((m) => m.openFileTile({ name: 'all-plants.csv', text: ${JSON.stringify(LONG)} }))`);
  const box = `[...document.querySelectorAll('.file-table')].find((e) => e.clientHeight)`;
  const plant = () => p.eval(`(() => { const t = ${box}, y = t.getBoundingClientRect().top + 40; return [...t.querySelectorAll('tbody tr')].find((r) => r.getBoundingClientRect().bottom > y)?.textContent; })()`);
  await until(p, `${box}?.querySelector('.file-table-more')`);
  await p.eval(`${box}.querySelector('.file-table-more').click()`);
  await until(p, `${box}.querySelectorAll('tbody tr').length === 900`);
  await p.eval(`(() => { ${box}.scrollTop = 17000; })()`);
  await sleep(700);
  const deep = await plant();
  await again(".file-table tr");
  await until(p, `${box}?.scrollTop > 16000`, 3000);
  check(/^Plant [3-6]\d\d/.test(deep) && (await plant()) === deep, "a long table is open at the same row, also far past the rows it begins with", { deep, now: await plant() });
  console.log("— a very wide table");
  const broad = [Array.from({ length: 5000 }, (_, i) => `c${i}`).join(","), "1,2,3", ...Array.from({ length: 300 }, () => "4,5,6")].join("\n");
  await p.eval(`__mod('lib/fileOpen.ts').then((m) => m.openFileTile({ name: 'wide.csv', text: ${JSON.stringify(broad)} }))`);
  const its = `[...document.querySelectorAll('.file-table')].find((e) => e.querySelector('th')?.textContent === 'c0')`;
  await until(p, `!!${its}`, 8000);
  const drawn = await p.eval(`(() => { const t = ${its}, cells = (r) => [...r.cells].map((c) => c.textContent); const head = cells(t.querySelector('thead tr')), first = cells(t.querySelector('tbody tr')); return { head: head.length, says: head.at(-1), first: first.length, one: first[0], last: first.at(-1) }; })()`);
  check(drawn.head === 201 && drawn.says === "4,800 more" && drawn.first === 201 && drawn.one === "1" && !drawn.last, "of a very wide table 200 columns are drawn, and the last cell says how many more there are", drawn);
  check(!p.errors.length, "no page errors", p.errors);
  await p.close();

  console.log("— beside its chat");
  await mock("/__mock/mosaics/reset");
  const q = await device();
  await q.viewport(1440, 900);
  await signIn(q, "Laptop");
  await ws(q, `m.openSession('${CHATS[0]}', { pane: m.workspace.focused() })`);
  for (const id of CHATS.slice(1, 3)) await ws(q, `m.openSession('${id}', { beside: true })`);
  await sleep(500);
  const bad = [];
  for (const id of CHATS.slice(0, 3)) {
    // Another tile is the active one: a file belongs to the chat it comes from.
    await ws(q, `m.focusPane(m.paneShowing('${CHATS[id === CHATS[0] ? 1 : 0]}'))`);
    await q.eval(`__mod('lib/fileOpen.ts').then((m) => m.openFileTile({ name: 'plants.csv', text: ${JSON.stringify(SHEET)}, sessionId: '${id}' }))`);
    await until(q, `document.querySelector('.file-table tr')`);
    const at = await still(q);
    const [chat, file] = await q.eval(`Promise.all([__mod('lib/workspace.ts')]).then(([m]) => [m.paneShowing('${id}'), document.querySelector('.file-table').closest('.pane').dataset.paneId])`);
    if (!touch(at[chat], at[file])) bad.push({ id, chat: at[chat], file: at[file] });
    if (id === CHATS[2]) await q.shot(`${SHOTS}/arranged-beside.png`);
    await ws(q, `m.closePane('${file}')`);
    await still(q);
  }
  check(!bad.length, "a table opened from a chat stands at the side of that chat, whichever tile is active", bad);

  console.log("— the grips");
  await ws(q, `m.openSession('${CHATS[3]}', { beside: true })`);
  const four = await still(q);
  await ws(q, `m.setLayoutKind('grid'); m.setLayoutKind('dwindle')`);
  await q.viewport(1280, 1000);
  await still(q);
  const grips = async () => {
    const at = Object.values(await tiles(q));
    return (await q.eval(`[...document.querySelectorAll('.divider')].map((d) => { const r = d.querySelector('.divider-grip').getBoundingClientRect(), b = d.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, tall: b.height > b.width, box: [b.left, b.top, b.width, b.height] }; })`)).map((g) => {
      // The tiles it is between: those that reach it from both sides.
      const near = at.filter(([x, y, w, h]) => (g.tall ? Math.abs(x + w - g.x) < 9 || Math.abs(x - g.x) < 9 : Math.abs(y + h - g.y) < 9 || Math.abs(y - g.y) < 9) && (g.tall ? y < g.box[1] + g.box[3] - 9 && y + h > g.box[1] + 9 : x < g.box[0] + g.box[2] - 9 && x + w > g.box[0] + 9));
      const from = Math.min(...near.map((t) => t[g.tall ? 1 : 0])), to = Math.max(...near.map((t) => t[g.tall ? 1 : 0] + t[g.tall ? 3 : 2]));
      return { off: Math.round(((g.tall ? g.y : g.x) - (from + to) / 2) * 10) / 10, near: near.length };
    });
  };
  const off = await grips();
  check(Object.keys(four).length === 4 && off.length === 3 && off.every((g) => g.near >= 2 && Math.abs(g.off) <= 1), "each grip is in the middle of the tiles it is between", off);

  console.log("— a very wide screen");
  for (const id of CHATS.slice(4)) await ws(q, `m.openSession('${id}', { beside: true })`);
  await still(q);
  await q.shot(`${SHOTS}/arranged-small-window.png`);
  await q.viewport(5000, 1400);
  const wide = Object.values(await still(q));
  check(wide.length === 6 && wide.every(([, , w, h]) => w >= 420 && w <= 1000 && h > 1000), "six chats opened in a small window stand side by side on it, each as wide as one reads well", wide);
  await q.shot(`${SHOTS}/arranged-wide.png`);
  await q.viewport(1440, 900);
  const normal = await still(q);
  check(Object.values(normal).every(([, , w, h]) => w >= 240 && h >= 150), "back on a laptop none is too small", normal);
  await ws(q, `const d = m.workspace.geometry().dividers[0]; m.setDividerRatio(d.target, 0.36)`);
  const mine = await still(q);
  await q.viewport(5000, 1400);
  await still(q);
  await q.viewport(1440, 900);
  check(same(mine, await still(q), 2), "what is arranged by hand comes back as it was after another screen", { mine, now: await tiles(q) });

  console.log("— the ways to arrange them");
  for (const theme of ["dark", "light"]) {
    await q.theme(theme);
    const tab = await q.box(".ws-pill.active");
    await q.eval(`document.querySelector('.ws-pill.active').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: ${tab.cx}, clientY: ${tab.cy} }))`);
    const room = await until(q, `document.querySelector('.menu-pop .menu')?.getBoundingClientRect().height`);
    const ways = await until(q, `(() => { const all = [...document.querySelectorAll('.arrangement')]; return all.length && all.map((e) => ({ name: e.textContent.trim(), on: e.getAttribute('aria-checked') === 'true', off: e.disabled, tiles: e.querySelectorAll('i').length, w: e.scrollWidth <= e.clientWidth + 1 })); })()`);
    check(JSON.stringify(ways?.map((w) => w.name)) === JSON.stringify(["Automatic", "One large", "Columns", "Rows", "Grid", "One at a time"]) && ways.every((w) => w.tiles >= 6 && w.w) && ways.find((w) => w.name === "Columns").off && !ways.find((w) => w.name === "Grid").off, `${theme}: the mosaic's menu has each way as a picture of these six tiles, with a plain name, what has no room here can't be pressed`, ways);
    check(!ways.some((w) => w.on) || theme === "light", "…arranged by hand it is none of them", ways);
    check(Math.abs((await q.eval(`document.querySelector('.menu-pop .menu').getBoundingClientRect().height`)) - room) <= 1, "…and the menu doesn't grow when they come", room);
    await sleep(250);
    await q.shot(`${SHOTS}/arranged-ways-${theme}.png`);
    await q.eval(`[...document.querySelectorAll('.arrangement')].find((e) => e.textContent.trim() === '${theme === "dark" ? "Grid" : "Automatic"}').click()`);
    const now = Object.values(await still(q));
    check((await ws(q, `return m.workspace.layoutKind()`)) === (theme === "dark" ? "grid" : "dwindle") && now.length === 6 && now.every(([, , w, h]) => w >= 180 && h >= 150), "one press arranges them so", now);
  }
  check(!q.errors.length, "no page errors", q.errors);
  await q.close();
  c.close();
  finish();
});
