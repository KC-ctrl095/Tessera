// A phone held sideways: one bar, the chat's, with the way to the list and to something new in it, and a message box of
// one line, so that most of the height is the chat. It shows one chat, as upright, and turning it changes nothing. An
// opened foldable keeps its two, also while its keyboard takes half of the height.
import { SHOTS, check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";

const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => { ${js} })`);
const A = "ses_2b7e91c04d5a", B = "ses_7a1c5e93b2d0";
const look = (p) => p.eval(`(() => {
  const on = (e) => { const r = e?.getBoundingClientRect(); return !!r && r.width > 0 && r.height > 0 && r.right > 1 && r.left < innerWidth - 1; };
  const panes = [...document.querySelectorAll('.pane')].filter(on), pane = document.querySelector('.pane.focused');
  const box = (s) => { const r = pane.querySelector(s)?.getBoundingClientRect(); return r && { top: Math.round(r.top), h: Math.round(r.height), l: Math.round(r.left), r: Math.round(r.right) }; };
  const text = pane.querySelector('.transcript'), dock = pane.querySelector('.composer-dock');
  return { app: on(document.querySelector('.topbar')), n: panes.length, id: pane.dataset.paneId, head: box('.pane-head'), text: box('.transcript'), box: box('.composer'), free: Math.round(dock.getBoundingClientRect().top - text.getBoundingClientRect().top),
    list: on(pane.querySelector('.head-menu')), more: on(pane.querySelector('.head-new')), bell: on(document.querySelector('.topbar .bell, .topbar [aria-label^=Notification]')), end: Math.round(text.scrollHeight - text.clientHeight - text.scrollTop), wide: document.documentElement.scrollWidth > innerWidth };
})()`);

run(async () => {
  for (const theme of ["dark", "light"]) {
    for (const [name, w, h, dpr] of [["phone", 412, 915, 3.5], ["cover", 344, 882, 2.625]]) {
      await mock("/__mock/reset");
      await mock("/__mock/mosaics/reset");
      const p = await device();
      await p.viewport(w, h, true, dpr);
      await signIn(p, `${name} ${theme}`);
      await p.theme(theme);
      await ws(p, `m.openSession('${A}', { pane: m.workspace.focused() })`);
      await sleep(300);
      await ws(p, `m.openSession('${B}', { beside: true })`);
      await sleep(900);
      const up = await look(p);
      await p.viewport(h, w, true, dpr);
      await sleep(900);
      const side = await look(p);
      check(!side.app && side.n === 1 && side.head.top <= 1 && side.list && side.more, `${name} ${theme}, sideways: one bar over one chat, with the list and a new chat in it`, side);
      check(side.free >= 0.66 * w && side.box.h <= 56 && !side.wide, `…two thirds of the height are the chat, the message box is one line`, side);
      check(side.id === up.id && side.end <= 2, "…the same chat, still at its end", { up, side });
      await p.shot(`${SHOTS}/sideways-${name.split(" ")[0].toLowerCase()}-${theme}.png`);
      await p.eval(`document.querySelector('.pane.focused .head-menu').click()`);
      await sleep(500);
      check(await p.eval(`(() => { const r = document.querySelector('.sidebar').getBoundingClientRect(); return r.left > -2 && r.width > 200 && r.right <= innerWidth + 1; })()`), "…the list opens from there");
      await p.shot(`${SHOTS}/sideways-list-${name.split(" ")[0].toLowerCase()}-${theme}.png`);
      await p.eval(`__mod('lib/ui.ts').then((m) => m.setDrawerOpen(false))`);
      await sleep(400);
      await p.viewport(w, h, true, dpr);
      await sleep(900);
      const again = await look(p);
      check(again.id === up.id && again.n === 1 && again.end <= 2 && again.box.h === up.box.h, "upright again it is as it was", { up, again });
      check(!p.errors.length, "no page errors", p.errors);
      await p.close();
    }
  }
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const f = await device();
  await f.viewport(769, 693, true, 2.625);
  await signIn(f, "Fold");
  await ws(f, `m.openSession('${A}', { pane: m.workspace.focused() })`);
  await sleep(300);
  await ws(f, `m.openSession('${B}', { beside: true })`);
  await sleep(700);
  const open = await look(f);
  check(open.app && open.n === 2, "an opened foldable has its bar and two chats", open);
  // (Its keyboard: the window gets lower, the screen doesn't.)
  await f.send("Emulation.setDeviceMetricsOverride", { width: 769, height: 380, screenWidth: 769, screenHeight: 693, deviceScaleFactor: 2.625, mobile: true });
  await sleep(700);
  const typing = await look(f);
  check(typing.app && typing.n === 2, "…also while its keyboard is open", typing);
  check(!f.errors.length, "no page errors", f.errors);
  await f.close();
  finish();
});
