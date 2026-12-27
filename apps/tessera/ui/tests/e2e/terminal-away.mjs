// A terminal whose tile is closed is only put away: what runs in it goes on, the New menu lists it by what runs, and
// it comes back with its lines. In a full-screen program Alt+W is the program's. After a restart of the server the old
// lines stay, one quiet line says what happened, and a new shell goes on below it: no bar, no button, and no shell
// left behind that nobody can reach.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then((m) => { ${js} })`);
const until = async (fn, ms) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await fn().catch(() => null)) return true;
  return false;
};
const screen = (p, pane) => p.eval(`[...(document.querySelector('[data-pane-id="${pane}"] .xterm-rows')?.children ?? [])].map((r) => r.textContent.trimEnd()).join('\\n').trimEnd()`);
/** The rows of the New menu's list of terminals. */
const listed = async (p) => {
  await p.click(".topbar .tb-new-more");
  await sleep(500);
  return p.eval(`[...document.querySelectorAll('.menu-pop [data-terminal]')].map((e) => [e.querySelector('.menu-label').textContent, e.querySelector('.menu-desc').textContent])`);
};
const escape = async (p) => (await p.key("Escape", "Escape", 0, 27), await sleep(200));

run(async () => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  let probe = await wsClient("probe");
  const terms = async () => (await probe.rpc("mock_terminal")).result.terms;
  await probe.rpc("set_terminal_settings", { settings: { access: "sandboxed", idle_minutes: 60 } });

  const p = await device();
  await p.viewport(1440, 900);
  await signIn(p, "Desk");
  await p.theme("dark");
  const open = async () => {
    const pane = await ws(p, `return m.openPane({ type: 'terminal', machine: null })`);
    await until(async () => /\$$/.test(await screen(p, pane)), 8000);
    await p.click(`[data-pane-id="${pane}"] .term-screen`);
    return pane;
  };
  const type = async (line) => (await p.type(line), await p.key("Enter"), await sleep(300));
  const idOf = (pane) => ws(p, `return m.workspace.panes['${pane}']?.content.termId`);

  console.log("— closed while something runs in it");
  const a = await open();
  const first = await idOf(a);
  await type("echo before it");
  await type("serve --port 5173");
  await p.click(`[data-pane-id="${a}"] .head-close`);
  await sleep(500);
  check(!(await p.eval(`!!document.querySelector('.modal, [role=alertdialog]')`)) && !(await ws(p, `return !!m.workspace.panes['${a}']`)), "the X closes the tile and asks nothing");
  let now = await terms();
  check(now.length === 1 && now[0].id === first && now[0].runs === "serve --port 5173" && !now[0].conn, "what runs in it goes on, on the server", now);
  const list = await listed(p);
  check(JSON.stringify(list) === JSON.stringify([["serve --port 5173", "Still running"]]), "the New menu lists it by what runs", list);
  await p.shot(`${SHOTS}/terminal-away-menu-dark.png`);
  await p.click(".menu-pop [data-terminal]");
  await sleep(700);
  const back = await ws(p, `return m.workspace.focused()`);
  check((await idOf(back)) === first && /before it[\s\S]*listening on port 5173/.test(await screen(p, back)), "picked there it is back, the same one with its lines", await screen(p, back));
  const none = await listed(p);
  check(!none.length, "…and no longer in the list while a tile shows it", none);
  await escape(p);

  console.log("— closed and brought back with the keys");
  await p.click(`[data-pane-id="${back}"] .term-screen`);
  await p.key("w", "KeyW", 1, 87);
  await sleep(400);
  check(!(await ws(p, `return !!m.workspace.panes['${back}']`)), "Alt+W closes its tile");
  await p.key("W", "KeyW", 1 | 8, 87);
  await sleep(700);
  check((await idOf(back)) === first && /listening on port 5173/.test(await screen(p, back)), "“Bring a closed tile back” brings the same one, with its lines", await screen(p, back));
  await p.click(`[data-pane-id="${back}"] .term-screen`);
  await p.key("c", "KeyC", 2, 67);
  await sleep(300);

  console.log("— a program that has the whole terminal");
  await type("editor");
  await until(async () => /first line/.test(await screen(p, back)), 3000);
  await p.key("w", "KeyW", 1, 87);
  await p.key("u", "KeyU", 1, 85);
  await sleep(300);
  now = await terms();
  check((await idOf(back)) === first && now[0].inputs.slice(-2).join() === "\x1bw,\x1bu", "Alt+W and Alt+U are the editor's: its tile stays", now[0]?.inputs.slice(-3));
  await p.key("c", "KeyC", 2, 67);
  await sleep(300);

  console.log("— where nothing runs it ends after a while");
  await probe.rpc("mock_terminal", { grace_ms: 700 });
  await p.key("w", "KeyW", 1, 87);
  await sleep(300);
  const idle = await listed(p);
  check(JSON.stringify(idle) === JSON.stringify([["Terminal", "Nothing runs in it"]]), "until then the New menu lists it too", idle);
  await escape(p);
  await until(async () => !(await terms()).length, 3000);
  await p.key("W", "KeyW", 1 | 8, 87);
  await until(async () => /\$$/.test(await screen(p, back)), 5000);
  const later = await screen(p, back);
  check(/^Closed because nothing ran in it and no device showed it for .+\n[\s\S]*\$$/.test(later) && (await idOf(back)) !== first, "brought back after that, it says so in one line and goes on with a new shell", later);
  await probe.rpc("mock_terminal", { grace_ms: 600000 });

  console.log("— the server restarts");
  const other = await open();
  await type("echo what stood here");
  await p.click(`[data-pane-id="${back}"] .term-screen`);
  await type("editor");
  await until(async () => /first line/.test(await screen(p, back)), 3000);
  const gone = (await terms()).map((t) => t.id);
  await probe.rpc("mock_terminal", { restart: true });
  await mock("/__mock/drop");
  probe = await wsClient("probe");
  await until(async () => (await terms()).length === 2, 15000);
  await until(async () => /\$$/.test(await screen(p, other)) && /\$$/.test(await screen(p, back)), 8000);
  await sleep(600);
  const said = /The server restarted at \d{1,2}:\d\d.*, what ran here ended/;
  const lines = await screen(p, other);
  check(/what stood here[\s\S]*\n/.test(lines) && said.test(lines) && lines.search(said) > lines.indexOf("what stood here") && lines.search(/Welcome/) !== lines.lastIndexOf("Welcome"), "the old lines stay, one line says what happened, and a new shell goes on below", lines);
  const full = await screen(p, back);
  check(said.test(full) && !/first line/.test(full) && /\$$/.test(full), "one that a full-screen program had is a plain terminal again", full);
  check(!(await p.eval(`!!document.querySelector('.term-ended, .term-note')`)), "no bar and no button");
  await p.shot(`${SHOTS}/terminal-away-restart-dark.png`);
  await p.click(`[data-pane-id="${other}"] .term-screen`);
  await type("echo and on");
  check(/\nand on\n/.test(await screen(p, other)), "one types on in it", await screen(p, other));
  // The computers are asked for again after a restart: that once opened a second shell under the first.
  await probe.rpc("mock_machines", { list: (await probe.rpc("list_machines")).result });
  await sleep(800);
  now = await terms();
  const shown = [await idOf(back), await idOf(other)];
  check(now.length === 2 && now.every((t) => t.conn && shown.includes(t.id) && !gone.includes(t.id)), "each tile has its own shell, and there is none that no tile shows", [now.map((t) => [t.id, t.conn]), shown]);
  await mock("/__mock/drop");
  probe = await wsClient("probe");
  await until(async () => (await terms()).every((t) => t.conn), 15000);
  await sleep(800);
  check(/what stood here[\s\S]*The server restarted[\s\S]*and on/.test(await screen(p, other)), "all of it is still there after the connection dropped once more", await screen(p, other));

  console.log("— never too many");
  await probe.rpc("mock_terminal", { end: { id: shown[0] } });
  await p.click(`[data-pane-id="${other}"] .head-close`);
  for (let i = 0; i < 4; i++) {
    const pane = await open();
    await p.click(`[data-pane-id="${pane}"] .head-close`);
    await sleep(200);
  }
  const fifth = await open();
  now = await terms();
  check(now.length === 4 && now.some((t) => t.conn) && !(await p.eval(`!!document.querySelector('[data-pane-id="${fifth}"] .term-note')`)), "with four put away a new one opens, the one that waited longest makes room", now.map((t) => [t.id, t.conn]));

  console.log("— in light");
  await p.theme("light");
  await listed(p);
  await p.shot(`${SHOTS}/terminal-away-menu-light.png`);
  await escape(p);
  check(!p.errors.length, "no page errors", p.errors.slice(0, 3));
  probe.close();
  await finish([p]);
});
